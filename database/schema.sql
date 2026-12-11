create extension if not exists pgcrypto;
create extension if not exists vector;

create table if not exists public.collections (
  id uuid primary key default gen_random_uuid(),
  name text not null unique,
  description text,
  created_at timestamptz not null default now()
);

create table if not exists public.documents (
  id uuid primary key default gen_random_uuid(),
  collection_id uuid references public.collections(id) on delete set null,
  title text not null,
  file_name text not null,
  storage_key text not null unique,
  mime_type text not null,
  file_size_bytes bigint not null check (file_size_bytes > 0),
  status text not null default 'uploaded'
    check (status in ('uploaded','processing','indexed','failed')),
  collection text not null default 'Unsorted',
  description text,
  extracted_text text,
  error_message text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.knowledge_chunks (
  id uuid primary key default gen_random_uuid(),
  document_id uuid not null references public.documents(id) on delete cascade,
  chunk_index integer not null,
  content text not null,
  location_label text,
  page_number integer,
  slide_number integer,
  section_title text,
  citation text,
  search_vector tsvector generated always as (to_tsvector('english', coalesce(content, ''))) stored,
  embedding vector(1536),
  created_at timestamptz not null default now(),
  unique(document_id, chunk_index)
);

create index if not exists documents_status_idx on public.documents(status);
create index if not exists documents_collection_idx on public.documents(collection);
create index if not exists knowledge_chunks_document_idx on public.knowledge_chunks(document_id);
create index if not exists knowledge_chunks_search_idx on public.knowledge_chunks using gin(search_vector);
create index if not exists knowledge_chunks_embedding_idx on public.knowledge_chunks using hnsw (embedding vector_cosine_ops);

insert into public.collections(name, description)
values ('Unsorted', 'Materials not yet assigned to a collection')
on conflict (name) do nothing;

alter table public.collections enable row level security;
alter table public.documents enable row level security;
alter table public.knowledge_chunks enable row level security;

-- No public/anon policies are created. The initial Worker accesses data server-side
-- using a service-role key stored only as a Worker secret. Add owner-scoped policies
-- before introducing end-user Supabase sessions or direct browser database access.

create or replace function public.search_knowledge_chunks(
  search_query text,
  result_limit integer default 8
)
returns table (
  chunk_id uuid,
  document_id uuid,
  document_title text,
  content text,
  location_label text,
  citation text,
  rank real
)
language sql
stable
security invoker
set search_path = public
as $$
  select
    kc.id as chunk_id,
    d.id as document_id,
    d.title as document_title,
    kc.content,
    coalesce(kc.location_label,
      case when kc.page_number is not null then 'Page ' || kc.page_number::text
           when kc.slide_number is not null then 'Slide ' || kc.slide_number::text
           else kc.section_title end) as location_label,
    coalesce(kc.citation, d.title) as citation,
    ts_rank(kc.search_vector, websearch_to_tsquery('english', search_query)) as rank
  from public.knowledge_chunks kc
  join public.documents d on d.id = kc.document_id
  where d.status = 'indexed'
    and kc.search_vector @@ websearch_to_tsquery('english', search_query)
  order by rank desc, d.title
  limit greatest(1, least(result_limit, 20));
$$;

revoke all on function public.search_knowledge_chunks(text, integer) from public, anon, authenticated;
grant execute on function public.search_knowledge_chunks(text, integer) to service_role;

grant usage on schema public to service_role;
grant select, insert, update, delete on public.collections, public.documents, public.knowledge_chunks to service_role;


-- Hybrid retrieval combines PostgreSQL full-text ranking with pgvector cosine similarity.
create or replace function public.search_knowledge_hybrid(
  search_query text,
  query_embedding vector(1536),
  result_limit integer default 8
)
returns table (
  chunk_id uuid,
  document_id uuid,
  document_title text,
  content text,
  location_label text,
  citation text,
  rank real
)
language sql
stable
security invoker
set search_path = public
as $$
  with lexical as (
    select kc.id,
      row_number() over (
        order by ts_rank(kc.search_vector, websearch_to_tsquery('english', search_query)) desc
      )::integer as position
    from public.knowledge_chunks kc
    join public.documents d on d.id = kc.document_id
    where d.status = 'indexed'
      and nullif(trim(search_query), '') is not null
      and kc.search_vector @@ websearch_to_tsquery('english', search_query)
    limit greatest(1, least(result_limit, 50))
  ),
  semantic as (
    select kc.id,
      row_number() over (order by kc.embedding <=> query_embedding)::integer as position
    from public.knowledge_chunks kc
    join public.documents d on d.id = kc.document_id
    where d.status = 'indexed' and kc.embedding is not null
    order by kc.embedding <=> query_embedding
    limit greatest(1, least(result_limit, 50))
  ),
  fused as (
    select id, sum(1.0 / (60 + position)) as score
    from (
      select id, position from lexical
      union all
      select id, position from semantic
    ) candidates
    group by id
  )
  select kc.id, d.id, d.title, kc.content,
    coalesce(kc.location_label,
      case when kc.page_number is not null then 'Page ' || kc.page_number::text
           when kc.slide_number is not null then 'Slide ' || kc.slide_number::text
           else kc.section_title end),
    coalesce(kc.citation, d.title),
    fused.score::real
  from fused
  join public.knowledge_chunks kc on kc.id = fused.id
  join public.documents d on d.id = kc.document_id
  order by fused.score desc
  limit greatest(1, least(result_limit, 20));
$$;

revoke all on function public.search_knowledge_hybrid(text, vector, integer) from public, anon, authenticated;
grant execute on function public.search_knowledge_hybrid(text, vector, integer) to service_role;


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
