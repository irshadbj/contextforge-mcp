-- ContextForge hybrid retrieval migration.
-- Run after database/schema.sql in the Supabase SQL Editor.

drop index if exists public.knowledge_chunks_embedding_idx;
create index knowledge_chunks_embedding_idx
  on public.knowledge_chunks
  using hnsw (embedding vector_cosine_ops);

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
    select
      kc.id,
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
    select
      kc.id,
      row_number() over (order by kc.embedding <=> query_embedding)::integer as position
    from public.knowledge_chunks kc
    join public.documents d on d.id = kc.document_id
    where d.status = 'indexed'
      and kc.embedding is not null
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
  select
    kc.id,
    d.id,
    d.title,
    kc.content,
    coalesce(
      kc.location_label,
      case
        when kc.page_number is not null then 'Page ' || kc.page_number::text
        when kc.slide_number is not null then 'Slide ' || kc.slide_number::text
        else kc.section_title
      end
    ),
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
