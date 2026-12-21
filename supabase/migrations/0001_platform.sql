create extension if not exists pgcrypto;

create type public.tenant_role as enum ('owner', 'admin', 'member');
create type public.document_category as enum ('resume', 'business_record', 'general');
create type public.index_operation as enum ('upsert', 'delete');
create type public.index_workload as enum ('realtime', 'bulk');

create table public.tenants (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 2 and 120),
  created_at timestamptz not null default now()
);

create table public.tenant_members (
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role public.tenant_role not null default 'member',
  created_at timestamptz not null default now(),
  primary key (tenant_id, user_id)
);

create table public.documents (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  title text not null check (char_length(title) between 1 and 300),
  content text not null check (char_length(content) between 1 and 100000),
  category public.document_category not null default 'general',
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'),
  workload public.index_workload not null default 'realtime',
  version bigint not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index documents_tenant_category_idx on public.documents (tenant_id, category);
create index tenant_members_user_idx on public.tenant_members (user_id, tenant_id);

create table public.index_outbox (
  id bigint generated always as identity primary key,
  tenant_id uuid not null,
  document_id uuid not null,
  operation public.index_operation not null,
  workload public.index_workload not null default 'realtime',
  created_at timestamptz not null default now(),
  enqueued_at timestamptz
);

create index index_outbox_pending_idx on public.index_outbox (created_at) where enqueued_at is null;

create function public.is_tenant_member(check_tenant uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.tenant_members tm
    where tm.tenant_id = check_tenant
      and tm.user_id = (select auth.uid())
  );
$$;

create function public.create_tenant(tenant_name text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  created_tenant public.tenants;
begin
  if auth.uid() is null then
    raise exception 'Authentication required' using errcode = '42501';
  end if;
  if char_length(trim(tenant_name)) not between 2 and 120 then
    raise exception 'Tenant name must be 2–120 characters' using errcode = '22023';
  end if;

  insert into public.tenants (name) values (trim(tenant_name))
    returning * into created_tenant;
  insert into public.tenant_members (tenant_id, user_id, role)
    values (created_tenant.id, auth.uid(), 'owner');
  return to_jsonb(created_tenant);
end;
$$;

create function public.write_document_outbox()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' then
    insert into public.index_outbox (tenant_id, document_id, operation, workload)
      values (old.tenant_id, old.id, 'delete', old.workload);
    return old;
  end if;

  if tg_op = 'UPDATE' then
    if new.tenant_id <> old.tenant_id then
      raise exception 'Document tenant cannot be changed' using errcode = '42501';
    end if;
    new.version := old.version + 1;
    new.updated_at := now();
  end if;
  insert into public.index_outbox (tenant_id, document_id, operation, workload)
    values (new.tenant_id, new.id, 'upsert', new.workload);
  return new;
end;
$$;

create function public.bulk_insert_documents(target_tenant uuid, input_documents jsonb)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  item jsonb;
  inserted_count integer := 0;
begin
  if auth.uid() is null or not public.is_tenant_member(target_tenant) then
    raise exception 'Not authorized for this tenant' using errcode = '42501';
  end if;
  if input_documents is null or jsonb_typeof(input_documents) is distinct from 'array' then
    raise exception 'Bulk import must contain a JSON array' using errcode = '22023';
  end if;
  if jsonb_array_length(input_documents) not between 1 and 500 then
    raise exception 'Bulk import must contain 1–500 documents' using errcode = '22023';
  end if;

  for item in select value from jsonb_array_elements(input_documents)
  loop
    insert into public.documents (tenant_id, title, content, category, metadata, workload)
    values (
      target_tenant,
      item->>'title',
      item->>'content',
      coalesce(item->>'category', 'general')::public.document_category,
      coalesce(item->'metadata', '{}'::jsonb),
      'bulk'
    );
    inserted_count := inserted_count + 1;
  end loop;
  return inserted_count;
end;
$$;

create trigger documents_write_outbox
  before insert or update or delete on public.documents
  for each row execute function public.write_document_outbox();

alter table public.tenants enable row level security;
alter table public.tenant_members enable row level security;
alter table public.documents enable row level security;
alter table public.index_outbox enable row level security;

create policy "Members can read their tenants"
  on public.tenants for select to authenticated
  using (public.is_tenant_member(id));

create policy "Users can read memberships in their tenants"
  on public.tenant_members for select to authenticated
  using (public.is_tenant_member(tenant_id));

create policy "Members can read tenant documents"
  on public.documents for select to authenticated
  using (public.is_tenant_member(tenant_id));

create policy "Members can create tenant documents"
  on public.documents for insert to authenticated
  with check (public.is_tenant_member(tenant_id));

create policy "Members can update tenant documents"
  on public.documents for update to authenticated
  using (public.is_tenant_member(tenant_id))
  with check (public.is_tenant_member(tenant_id));

create policy "Members can delete tenant documents"
  on public.documents for delete to authenticated
  using (public.is_tenant_member(tenant_id));

revoke all on public.index_outbox from anon, authenticated;
grant select, insert, update, delete on public.tenants, public.tenant_members, public.documents to authenticated;
revoke insert, update on public.documents from authenticated;
grant insert (tenant_id, title, content, category, metadata) on public.documents to authenticated;
grant update (title, content, category, metadata) on public.documents to authenticated;
grant select on public.documents to service_role;
grant usage, select on all sequences in schema public to service_role;
grant select, update on public.index_outbox to service_role;
revoke all on function public.create_tenant(text) from public, anon;
revoke all on function public.is_tenant_member(uuid) from public, anon;
revoke all on function public.bulk_insert_documents(uuid, jsonb) from public, anon;
grant execute on function public.create_tenant(text) to authenticated;
grant execute on function public.is_tenant_member(uuid) to authenticated;
grant execute on function public.bulk_insert_documents(uuid, jsonb) to authenticated;
