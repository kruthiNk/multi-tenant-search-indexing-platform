alter table public.documents
  add column mime_type text,
  add column file_size_bytes bigint not null default 0
    check (file_size_bytes between 0 and 26214400),
  add column storage_path text unique,
  add constraint documents_storage_path_matches_identity
    check (
      storage_path is null
      or storage_path like tenant_id::text || '/' || id::text || '/%'
    );

grant insert (id, tenant_id, category_id, title, content, metadata, mime_type, file_size_bytes, storage_path)
  on public.documents to authenticated;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'opusday-documents',
  'opusday-documents',
  false,
  26214400,
  array[
    'text/plain',
    'text/csv',
    'application/pdf',
    'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'image/png',
    'image/jpeg'
  ]
)
on conflict (id) do update
set public = excluded.public,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

create or replace function private.can_read_document_storage(p_name text)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_folders text[] := storage.foldername(p_name);
  v_tenant_id uuid;
begin
  if coalesce(array_length(v_folders, 1), 0) <> 2
     or v_folders[1] !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     or v_folders[2] !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    return false;
  end if;
  v_tenant_id := v_folders[1]::uuid;
  return private.is_tenant_member(v_tenant_id);
end;
$$;

create or replace function private.can_write_document_storage(p_name text)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_folders text[] := storage.foldername(p_name);
  v_tenant_id uuid;
begin
  if coalesce(array_length(v_folders, 1), 0) <> 2
     or v_folders[1] !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     or v_folders[2] !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    return false;
  end if;
  v_tenant_id := v_folders[1]::uuid;
  return private.has_tenant_role(
    v_tenant_id,
    array['owner', 'admin', 'editor']::public.tenant_role[]
  );
end;
$$;

revoke all on function private.can_read_document_storage(text) from public, anon, authenticated;
revoke all on function private.can_write_document_storage(text) from public, anon, authenticated;
grant execute on function private.can_read_document_storage(text) to authenticated;
grant execute on function private.can_write_document_storage(text) to authenticated;

create policy opusday_documents_storage_read
  on storage.objects for select to authenticated
  using (
    bucket_id = 'opusday-documents'
    and private.can_read_document_storage(name)
  );

create policy opusday_documents_storage_insert
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'opusday-documents'
    and private.can_write_document_storage(name)
  );

create policy opusday_documents_storage_update
  on storage.objects for update to authenticated
  using (
    bucket_id = 'opusday-documents'
    and private.can_write_document_storage(name)
  )
  with check (
    bucket_id = 'opusday-documents'
    and private.can_write_document_storage(name)
  );

create policy opusday_documents_storage_delete
  on storage.objects for delete to authenticated
  using (
    bucket_id = 'opusday-documents'
    and private.can_write_document_storage(name)
  );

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
  if v_count > 500 then
    raise exception 'at most 500 documents per call' using errcode = '54000';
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
    insert into public.documents (
      id, tenant_id, category_id, title, content, metadata,
      mime_type, file_size_bytes, storage_path
    )
    select d.id,
           p_tenant_id,
           d.category_id,
           d.title,
           coalesce(d.content, ''),
           coalesce(d.metadata, '{}'::jsonb),
           d.mime_type,
           d.file_size_bytes,
           d.storage_path
    from jsonb_to_recordset(p_documents)
      as d (
        id uuid,
        category_id uuid,
        title text,
        content text,
        metadata jsonb,
        mime_type text,
        file_size_bytes bigint,
        storage_path text
      )
    returning id;
end;
$$;

revoke all on function public.bulk_insert_documents(uuid, jsonb) from public, anon;
grant execute on function public.bulk_insert_documents(uuid, jsonb) to authenticated;
