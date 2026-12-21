-- =============================================================================
-- 0001_platform.sql
-- Multi-tenant document search platform (Supabase / PostgreSQL 15+).
--
-- Security model
--   * Tenant identity is NEVER taken from the client on trust. Every row-level
--     decision is made from auth.uid() (the verified JWT subject) joined to
--     public.tenant_members. A client-supplied tenant_id is only ever a claim
--     that RLS verifies against membership.
--   * Tables are locked down with column-level grants: clients cannot write
--     owner_id, version, timestamps, ids or the outbox.
--   * SECURITY DEFINER functions all pin search_path = '' and use fully
--     qualified names. Execute is revoked from PUBLIC/anon/authenticated and
--     granted only where intended.
--   * The `private` schema must NOT be in the API's exposed schemas
--     (Supabase default exposes only public / graphql_public).
--   * service_role is limited to: SELECT on documents/categories and the
--     worker RPCs (claim / complete / fail / purge). No direct outbox access.
--
-- Indexing protocol (for the worker)
--   * Each outbox event is unique on (document_id, doc_version, op): the DB
--     trigger is idempotent and replays never create duplicates.
--   * Delivery is at-least-once. Make the sink idempotent: index with external
--     versioning using doc_version (Elasticsearch version_type=external).
--     For op='upsert', read the document; if it no longer exists treat it as
--     deleted; if documents.version > event.doc_version index the newer
--     version (a later event exists anyway). Deletes carry old.version + 1 so
--     they always outrank the last upsert.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- Schemas and types
-- -----------------------------------------------------------------------------
create schema if not exists private;
revoke all on schema private from public, anon, authenticated, service_role;
grant usage on schema private to authenticated;  -- needed to evaluate RLS helpers

create type public.tenant_role as enum ('owner', 'admin', 'editor', 'viewer');

-- -----------------------------------------------------------------------------
-- Tables
-- -----------------------------------------------------------------------------
create table public.tenants (
  id          uuid primary key default gen_random_uuid(),
  name        text not null check (char_length(name) between 1 and 100),
  slug        text not null unique
              check (slug ~ '^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$'),
  created_by  uuid references auth.users (id) on delete set null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create table public.tenant_members (
  tenant_id   uuid not null references public.tenants (id) on delete cascade,
  user_id     uuid not null references auth.users (id) on delete cascade,
  role        public.tenant_role not null default 'viewer',
  created_at  timestamptz not null default now(),
  primary key (tenant_id, user_id)
);
create index tenant_members_user_idx on public.tenant_members (user_id);

create table public.categories (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null references public.tenants (id) on delete cascade,
  name        text not null check (char_length(name) between 1 and 100),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (tenant_id, id),     -- target for the composite FK from documents
  unique (tenant_id, name)
);

create table public.documents (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null references public.tenants (id) on delete cascade,
  category_id uuid,
  owner_id    uuid default auth.uid() references auth.users (id) on delete set null,
  title       text not null check (char_length(title) between 1 and 500),
  content     text not null default '' check (char_length(content) <= 1000000),
  metadata    jsonb not null default '{}'::jsonb
              check (jsonb_typeof(metadata) = 'object'
                     and pg_column_size(metadata) <= 65536),
  version     bigint not null default 1,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  -- Composite FK: a document can only point at a category of its own tenant.
  constraint documents_category_fk
    foreign key (tenant_id, category_id)
    references public.categories (tenant_id, id)
    on delete set null (category_id)
);
create index documents_tenant_created_idx  on public.documents (tenant_id, created_at desc, id);
create index documents_tenant_category_idx on public.documents (tenant_id, category_id);
create index documents_owner_idx           on public.documents (owner_id);
create index documents_metadata_gin_idx    on public.documents using gin (metadata jsonb_path_ops);

-- Intentionally no foreign keys: events must outlive their document (deletes)
-- and the tenant (cascade deletes) so the index can always be purged.
create table public.indexing_outbox (
  id           bigint generated always as identity primary key,
  tenant_id    uuid not null,
  document_id  uuid not null,
  op           text not null check (op in ('upsert', 'delete')),
  doc_version  bigint not null,
  status       text not null default 'pending'
               check (status in ('pending', 'processing', 'done', 'dead')),
  attempts     integer not null default 0,
  available_at timestamptz not null default now(),
  locked_at    timestamptz,
  locked_by    text,
  last_error   text,
  created_at   timestamptz not null default now(),
  processed_at timestamptz,
  constraint indexing_outbox_event_key unique (document_id, doc_version, op)
);
create index indexing_outbox_pending_idx
  on public.indexing_outbox (available_at, id) where status = 'pending';
create index indexing_outbox_processing_idx
  on public.indexing_outbox (locked_at) where status = 'processing';
create index indexing_outbox_done_idx
  on public.indexing_outbox (processed_at) where status = 'done';

-- -----------------------------------------------------------------------------
-- RLS helper functions (SECURITY DEFINER so policies on tenant_members do not
-- recurse into themselves). Identity always comes from auth.uid().
-- -----------------------------------------------------------------------------
create function private.is_tenant_member(p_tenant_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.tenant_members m
    where m.tenant_id = p_tenant_id
      and m.user_id = (select auth.uid())
  );
$$;

create function private.has_tenant_role(p_tenant_id uuid, p_roles public.tenant_role[])
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.tenant_members m
    where m.tenant_id = p_tenant_id
      and m.user_id = (select auth.uid())
      and m.role = any (p_roles)
  );
$$;

revoke all on function private.is_tenant_member(uuid) from public, anon, authenticated;
revoke all on function private.has_tenant_role(uuid, public.tenant_role[]) from public, anon, authenticated;
grant execute on function private.is_tenant_member(uuid) to authenticated;
grant execute on function private.has_tenant_role(uuid, public.tenant_role[]) to authenticated;

-- -----------------------------------------------------------------------------
-- Trigger functions
-- -----------------------------------------------------------------------------
create function private.touch_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

-- Immutability + monotonic version on every document update.
-- owner_id may only transition to NULL (the auth.users ON DELETE SET NULL
-- action); it can never be reassigned, and clients hold no UPDATE grant on it.
create function private.documents_guard_and_version()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.id is distinct from old.id
     or new.tenant_id is distinct from old.tenant_id
     or new.created_at is distinct from old.created_at
     or (new.owner_id is distinct from old.owner_id and new.owner_id is not null)
  then
    raise exception 'immutable document column change rejected'
      using errcode = '42501';
  end if;

  new.version    := old.version + 1;
  new.updated_at := now();
  return new;
end;
$$;

-- Transactional outbox writer. SECURITY DEFINER because clients have no
-- privileges on the outbox. Idempotent via the unique event key.
create function private.documents_enqueue_index_event()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' then
    insert into public.indexing_outbox (tenant_id, document_id, op, doc_version)
    values (old.tenant_id, old.id, 'delete', old.version + 1)
    on conflict on constraint indexing_outbox_event_key do nothing;
    return old;
  end if;

  insert into public.indexing_outbox (tenant_id, document_id, op, doc_version)
  values (new.tenant_id, new.id, 'upsert', new.version)
  on conflict on constraint indexing_outbox_event_key do nothing;
  return new;
end;
$$;

-- A tenant can never be left without an owner (role change or removal).
-- When the tenant itself is being deleted (cascade) the guard steps aside.
create function private.guard_last_owner()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.role = 'owner'
     and (tg_op = 'DELETE' or new.role <> 'owner')
     and exists (select 1 from public.tenants t where t.id = old.tenant_id)
     and not exists (
       select 1
       from public.tenant_members m
       where m.tenant_id = old.tenant_id
         and m.role = 'owner'
         and m.user_id <> old.user_id
     )
  then
    raise exception 'tenant must keep at least one owner'
      using errcode = '23514';
  end if;

  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end;
$$;

revoke all on function private.touch_updated_at() from public, anon, authenticated;
revoke all on function private.documents_guard_and_version() from public, anon, authenticated;
revoke all on function private.documents_enqueue_index_event() from public, anon, authenticated;
revoke all on function private.guard_last_owner() from public, anon, authenticated;

create trigger tenants_touch
  before update on public.tenants
  for each row execute function private.touch_updated_at();

create trigger categories_touch
  before update on public.categories
  for each row execute function private.touch_updated_at();

create trigger documents_guard
  before update on public.documents
  for each row execute function private.documents_guard_and_version();

create trigger documents_outbox
  after insert or update or delete on public.documents
  for each row execute function private.documents_enqueue_index_event();

create trigger tenant_members_guard_last_owner
  before update of role or delete on public.tenant_members
  for each row execute function private.guard_last_owner();

-- -----------------------------------------------------------------------------
-- Row-level security
-- -----------------------------------------------------------------------------
alter table public.tenants         enable row level security;
alter table public.tenant_members  enable row level security;
alter table public.categories      enable row level security;
alter table public.documents       enable row level security;
alter table public.indexing_outbox enable row level security;
-- indexing_outbox: RLS on with NO policies and no grants = inaccessible to
-- anon/authenticated. service_role reaches it only via the worker RPCs below.

-- tenants: members read; owner/admin rename; owner deletes. Creation is RPC-only.
create policy tenants_select on public.tenants
  for select to authenticated
  using (private.is_tenant_member(id));

create policy tenants_update on public.tenants
  for update to authenticated
  using      (private.has_tenant_role(id, array['owner','admin']::public.tenant_role[]))
  with check (private.has_tenant_role(id, array['owner','admin']::public.tenant_role[]));

create policy tenants_delete on public.tenants
  for delete to authenticated
  using (private.has_tenant_role(id, array['owner']::public.tenant_role[]));

-- tenant_members: members see co-members; owners manage everyone; admins manage
-- non-owners and cannot mint owners.
create policy tenant_members_select on public.tenant_members
  for select to authenticated
  using (private.is_tenant_member(tenant_id));

create policy tenant_members_insert on public.tenant_members
  for insert to authenticated
  with check (
    private.has_tenant_role(tenant_id, array['owner']::public.tenant_role[])
    or (private.has_tenant_role(tenant_id, array['admin']::public.tenant_role[])
        and role <> 'owner')
  );

create policy tenant_members_update on public.tenant_members
  for update to authenticated
  using (
    private.has_tenant_role(tenant_id, array['owner']::public.tenant_role[])
    or (private.has_tenant_role(tenant_id, array['admin']::public.tenant_role[])
        and role <> 'owner')
  )
  with check (
    private.has_tenant_role(tenant_id, array['owner']::public.tenant_role[])
    or (private.has_tenant_role(tenant_id, array['admin']::public.tenant_role[])
        and role <> 'owner')
  );

create policy tenant_members_delete on public.tenant_members
  for delete to authenticated
  using (
    user_id = (select auth.uid())  -- leave a tenant (last-owner guard applies)
    or private.has_tenant_role(tenant_id, array['owner']::public.tenant_role[])
    or (private.has_tenant_role(tenant_id, array['admin']::public.tenant_role[])
        and role <> 'owner')
  );

-- categories: members read; owner/admin manage.
create policy categories_select on public.categories
  for select to authenticated
  using (private.is_tenant_member(tenant_id));

create policy categories_insert on public.categories
  for insert to authenticated
  with check (private.has_tenant_role(tenant_id, array['owner','admin']::public.tenant_role[]));

create policy categories_update on public.categories
  for update to authenticated
  using      (private.has_tenant_role(tenant_id, array['owner','admin']::public.tenant_role[]))
  with check (private.has_tenant_role(tenant_id, array['owner','admin']::public.tenant_role[]));

create policy categories_delete on public.categories
  for delete to authenticated
  using (private.has_tenant_role(tenant_id, array['owner','admin']::public.tenant_role[]));

-- documents: members read; editors create (as themselves) and manage their own;
-- owners/admins manage all. tenant_id is verified against membership, never trusted.
create policy documents_select on public.documents
  for select to authenticated
  using (private.is_tenant_member(tenant_id));

create policy documents_insert on public.documents
  for insert to authenticated
  with check (
    owner_id = (select auth.uid())
    and private.has_tenant_role(tenant_id, array['owner','admin','editor']::public.tenant_role[])
  );

create policy documents_update on public.documents
  for update to authenticated
  using (
    private.has_tenant_role(tenant_id, array['owner','admin']::public.tenant_role[])
    or (private.has_tenant_role(tenant_id, array['editor']::public.tenant_role[])
        and owner_id = (select auth.uid()))
  )
  with check (
    private.has_tenant_role(tenant_id, array['owner','admin']::public.tenant_role[])
    or (private.has_tenant_role(tenant_id, array['editor']::public.tenant_role[])
        and owner_id = (select auth.uid()))
  );

create policy documents_delete on public.documents
  for delete to authenticated
  using (
    private.has_tenant_role(tenant_id, array['owner','admin']::public.tenant_role[])
    or (private.has_tenant_role(tenant_id, array['editor']::public.tenant_role[])
        and owner_id = (select auth.uid()))
  );

-- -----------------------------------------------------------------------------
-- Table and column grants (explicit allow-list; reset Supabase defaults first)
-- -----------------------------------------------------------------------------
revoke all on table
  public.tenants, public.tenant_members, public.categories,
  public.documents, public.indexing_outbox
from public, anon, authenticated, service_role;

grant select on public.tenants, public.tenant_members,
                public.categories, public.documents to authenticated;

grant update (name) on public.tenants to authenticated;   -- slug is immutable to clients
grant delete        on public.tenants to authenticated;

grant insert (tenant_id, user_id, role) on public.tenant_members to authenticated;
grant update (role)                     on public.tenant_members to authenticated;
grant delete                            on public.tenant_members to authenticated;

grant insert (tenant_id, name) on public.categories to authenticated;
grant update (name)            on public.categories to authenticated;
grant delete                   on public.categories to authenticated;

-- owner_id / version / timestamps / id are deliberately NOT writable by clients.
-- owner_id is filled from auth.uid() by its column default.
grant insert (tenant_id, category_id, title, content, metadata) on public.documents to authenticated;
grant update (category_id, title, content, metadata)            on public.documents to authenticated;
grant delete                                                     on public.documents to authenticated;

-- Worker (service_role) may read what it indexes. Nothing else directly.
grant select on public.documents, public.categories to service_role;

-- -----------------------------------------------------------------------------
-- RPC: safe tenant creation (caller becomes owner; identity from auth.uid())
-- -----------------------------------------------------------------------------
create function public.create_tenant(p_name text, p_slug text default null)
returns public.tenants
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid    uuid := auth.uid();
  v_name   text := btrim(p_name);
  v_slug   text;
  v_base   text;
  v_tenant public.tenants;
begin
  if v_uid is null then
    raise exception 'authentication required' using errcode = '28000';
  end if;

  if v_name is null or char_length(v_name) not between 1 and 100 then
    raise exception 'tenant name must be 1-100 characters' using errcode = '22023';
  end if;

  if (select count(*) from public.tenants t where t.created_by = v_uid) >= 25 then
    raise exception 'tenant creation limit reached' using errcode = '53400';
  end if;

  if p_slug is not null then
    v_slug := lower(btrim(p_slug));
  else
    v_base := btrim(lower(regexp_replace(v_name, '[^a-zA-Z0-9]+', '-', 'g')), '-');
    if v_base = '' then
      v_base := 'org';
    end if;
    v_slug := left(v_base, 40) || '-' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 6);
  end if;

  insert into public.tenants (name, slug, created_by)
  values (v_name, v_slug, v_uid)
  returning * into v_tenant;

  insert into public.tenant_members (tenant_id, user_id, role)
  values (v_tenant.id, v_uid, 'owner');

  return v_tenant;
end;
$$;

revoke all on function public.create_tenant(text, text) from public, anon;
grant execute on function public.create_tenant(text, text) to authenticated;

-- -----------------------------------------------------------------------------
-- RPC: atomic bulk insert. SECURITY INVOKER: RLS, column grants and triggers all
-- apply as the caller. One statement in one transaction: all rows or none.
-- tenant_id comes from the single p_tenant_id argument (verified against
-- membership), never from per-row JSON. Owner is always auth.uid().
-- -----------------------------------------------------------------------------
create function public.bulk_insert_documents(p_tenant_id uuid, p_documents jsonb)
returns setof uuid
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_count integer;
begin
  if auth.uid() is null then
    raise exception 'authentication required' using errcode = '28000';
  end if;

  if p_tenant_id is null or jsonb_typeof(p_documents) is distinct from 'array' then
    raise exception 'p_tenant_id and a JSON array of documents are required'
      using errcode = '22023';
  end if;

  v_count := jsonb_array_length(p_documents);
  if v_count = 0 then
    return;
  end if;
  if v_count > 1000 then
    raise exception 'at most 1000 documents per call' using errcode = '54000';
  end if;

  if not private.has_tenant_role(
       p_tenant_id, array['owner','admin','editor']::public.tenant_role[]) then
    raise exception 'insufficient privileges for tenant' using errcode = '42501';
  end if;

  if exists (
    select 1 from jsonb_array_elements(p_documents) e
    where jsonb_typeof(e) <> 'object'
  ) then
    raise exception 'every document must be a JSON object' using errcode = '22023';
  end if;

  return query
    insert into public.documents (tenant_id, category_id, title, content, metadata)
    select p_tenant_id,
           d.category_id,
           d.title,
           coalesce(d.content, ''),
           coalesce(d.metadata, '{}'::jsonb)
    from jsonb_to_recordset(p_documents)
         as d (category_id uuid, title text, content text, metadata jsonb)
    returning id;
end;
$$;

revoke all on function public.bulk_insert_documents(uuid, jsonb) from public, anon;
grant execute on function public.bulk_insert_documents(uuid, jsonb) to authenticated;

-- -----------------------------------------------------------------------------
-- Worker RPCs (service_role only)
-- -----------------------------------------------------------------------------

-- Claim a batch. SKIP LOCKED lets many workers run concurrently; rows stuck in
-- 'processing' past the lease are reclaimed (crash recovery).
create function public.claim_outbox_events(
  p_limit  integer  default 100,
  p_worker text     default null,
  p_lease  interval default interval '5 minutes'
)
returns setof public.indexing_outbox
language plpgsql
security definer
set search_path = ''
as $$
begin
  return query
    with c as (
      select o.id
      from public.indexing_outbox o
      where (o.status = 'pending'    and o.available_at <= now())
         or (o.status = 'processing' and o.locked_at < now() - p_lease)
      order by o.id
      limit least(greatest(coalesce(p_limit, 100), 1), 500)
      for update skip locked
    )
    update public.indexing_outbox o
       set status    = 'processing',
           attempts  = o.attempts + 1,
           locked_at = now(),
           locked_by = left(p_worker, 100)
      from c
     where o.id = c.id
    returning o.*;
end;
$$;

create function public.complete_outbox_events(p_ids bigint[])
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_rows integer;
begin
  update public.indexing_outbox o
     set status       = 'done',
         processed_at = now(),
         locked_at    = null,
         locked_by    = null,
         last_error   = null
   where o.id = any (p_ids)
     and o.status = 'processing';
  get diagnostics v_rows = row_count;
  return v_rows;
end;
$$;

-- Retry with capped exponential backoff; after 10 attempts the event is parked
-- as 'dead' for inspection.
create function public.fail_outbox_event(
  p_id       bigint,
  p_error    text,
  p_retry_in interval default null
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.indexing_outbox o
     set status       = case when o.attempts >= 10 then 'dead' else 'pending' end,
         available_at = now() + coalesce(
                          p_retry_in,
                          least(interval '1 hour',
                                interval '5 seconds'
                                  * power(2::double precision, o.attempts::double precision))),
         last_error   = left(p_error, 2000),
         locked_at    = null,
         locked_by    = null
   where o.id = p_id
     and o.status = 'processing';
end;
$$;

create function public.purge_outbox_events(p_older_than interval default interval '7 days')
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_rows integer;
begin
  delete from public.indexing_outbox o
   where o.status = 'done'
     and o.processed_at < now() - p_older_than;
  get diagnostics v_rows = row_count;
  return v_rows;
end;
$$;

revoke all on function public.claim_outbox_events(integer, text, interval)
  from public, anon, authenticated;
revoke all on function public.complete_outbox_events(bigint[])
  from public, anon, authenticated;
revoke all on function public.fail_outbox_event(bigint, text, interval)
  from public, anon, authenticated;
revoke all on function public.purge_outbox_events(interval)
  from public, anon, authenticated;

grant execute on function public.claim_outbox_events(integer, text, interval) to service_role;
grant execute on function public.complete_outbox_events(bigint[])             to service_role;
grant execute on function public.fail_outbox_event(bigint, text, interval)    to service_role;
grant execute on function public.purge_outbox_events(interval)                to service_role;
