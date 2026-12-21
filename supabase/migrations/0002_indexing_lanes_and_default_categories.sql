-- Keep interactive indexing isolated from bulk imports.
alter table public.indexing_outbox
  add column lane text not null default 'realtime'
  check (lane in ('realtime', 'bulk'));

create index indexing_outbox_lane_pending_idx
  on public.indexing_outbox (lane, available_at, id)
  where status = 'pending';

create or replace function private.documents_enqueue_index_event()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_lane text := coalesce(nullif(current_setting('app.index_lane', true), ''), 'realtime');
begin
  if v_lane not in ('realtime', 'bulk') then
    raise exception 'invalid indexing lane' using errcode = '22023';
  end if;

  if tg_op = 'DELETE' then
    insert into public.indexing_outbox (tenant_id, document_id, op, doc_version, lane)
    values (old.tenant_id, old.id, 'delete', old.version + 1, v_lane)
    on conflict on constraint indexing_outbox_event_key do nothing;
    return old;
  end if;

  insert into public.indexing_outbox (tenant_id, document_id, op, doc_version, lane)
  values (new.tenant_id, new.id, 'upsert', new.version, v_lane)
  on conflict on constraint indexing_outbox_event_key do nothing;
  return new;
end;
$$;

-- This RPC is an invoker function; RLS and the caller's grants still apply.
-- Set the lane transaction-locally so the document trigger labels its outbox
-- events as bulk without trusting a client-controlled row field.
create or replace function public.bulk_insert_documents(p_tenant_id uuid, p_documents jsonb)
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
  if v_count = 0 then return; end if;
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

  perform set_config('app.index_lane', 'bulk', true);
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

-- Each tenant starts with the platform's standard categories.
insert into public.categories (tenant_id, name)
select t.id, defaults.name
from public.tenants t
cross join (values ('resume'), ('business_record'), ('general')) as defaults(name)
on conflict (tenant_id, name) do nothing;

create function private.seed_default_categories()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.categories (tenant_id, name)
  values
    (new.id, 'resume'),
    (new.id, 'business_record'),
    (new.id, 'general')
  on conflict (tenant_id, name) do nothing;
  return new;
end;
$$;

revoke all on function private.seed_default_categories() from public, anon, authenticated;

create trigger tenants_seed_default_categories
  after insert on public.tenants
  for each row execute function private.seed_default_categories();

-- Add an optional lane selector to the service-role-only worker claim RPC.
drop function public.claim_outbox_events(integer, text, interval);

create function public.claim_outbox_events(
  p_limit integer default 100,
  p_worker text default null,
  p_lease interval default interval '5 minutes',
  p_lane text default null
)
returns setof public.indexing_outbox
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_lane is not null and p_lane not in ('realtime', 'bulk') then
    raise exception 'invalid indexing lane' using errcode = '22023';
  end if;

  return query
    with c as (
      select o.id
      from public.indexing_outbox o
      where (p_lane is null or o.lane = p_lane)
        and (
          (o.status = 'pending' and o.available_at <= now())
          or (o.status = 'processing' and o.locked_at < now() - p_lease)
        )
      order by o.id
      limit least(greatest(coalesce(p_limit, 100), 1), 500)
      for update skip locked
    )
    update public.indexing_outbox o
       set status = 'processing',
           attempts = o.attempts + 1,
           locked_at = now(),
           locked_by = left(p_worker, 100)
      from c
     where o.id = c.id
    returning o.*;
end;
$$;

revoke all on function public.claim_outbox_events(integer, text, interval, text)
  from public, anon, authenticated;
grant execute on function public.claim_outbox_events(integer, text, interval, text)
  to service_role;
