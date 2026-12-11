-- Atomic, staged replacement of document chunks.
-- Upload new chunks under a job id first; the RPC swaps them into the live table
-- in one transaction so a failed embedding batch never destroys the prior index.

create table if not exists public.knowledge_chunks_staging (
  job_id uuid not null,
  document_id uuid not null references public.documents(id) on delete cascade,
  chunk_index integer not null,
  content text not null,
  location_label text,
  page_number integer,
  slide_number integer,
  section_title text,
  citation text,
  embedding vector(1536) not null,
  created_at timestamptz not null default now(),
  primary key (job_id, chunk_index)
);

create index if not exists knowledge_chunks_staging_document_idx
  on public.knowledge_chunks_staging(document_id);
create index if not exists knowledge_chunks_staging_job_idx
  on public.knowledge_chunks_staging(job_id);

alter table public.knowledge_chunks_staging enable row level security;
grant select, insert, update, delete on public.knowledge_chunks_staging to service_role;

create or replace function public.replace_knowledge_chunks(
  p_document_id uuid,
  p_job_id uuid
)
returns integer
language plpgsql
security invoker
set search_path = public
as $$
declare
  staged_count integer;
  inserted_count integer;
begin
  -- Serialize concurrent commits for the same document.
  perform pg_advisory_xact_lock(hashtextextended(p_document_id::text, 0));

  select count(*)::integer
    into staged_count
    from public.knowledge_chunks_staging
    where document_id = p_document_id and job_id = p_job_id;

  if staged_count < 1 then
    raise exception 'No staged chunks found for this document and job';
  end if;

  delete from public.knowledge_chunks
    where document_id = p_document_id;

  insert into public.knowledge_chunks (
    document_id, chunk_index, content, location_label, page_number,
    slide_number, section_title, citation, embedding
  )
  select
    document_id, chunk_index, content, location_label, page_number,
    slide_number, section_title, citation, embedding
  from public.knowledge_chunks_staging
  where document_id = p_document_id and job_id = p_job_id
  order by chunk_index;

  get diagnostics inserted_count = row_count;

  delete from public.knowledge_chunks_staging
    where document_id = p_document_id and job_id = p_job_id;

  return inserted_count;
end;
$$;

revoke all on function public.replace_knowledge_chunks(uuid, uuid) from public, anon, authenticated;
grant execute on function public.replace_knowledge_chunks(uuid, uuid) to service_role;
