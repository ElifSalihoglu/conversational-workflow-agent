-- RAG chunk store. Idempotent: volumes created before the migration runner already have it.
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS rag_chunks (
  id           bigserial PRIMARY KEY,
  source_id    text NOT NULL,
  source_type  text NOT NULL CHECK (source_type IN ('markdown', 'json', 'pdf')),
  chunk_index  integer NOT NULL CHECK (chunk_index >= 0),
  content      text NOT NULL,
  content_hash text NOT NULL,
  metadata     jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- text-embedding-3-small; exact (sequential) vector search, no ANN index yet.
  embedding    vector(1536) NOT NULL,
  tsv          tsvector GENERATED ALWAYS AS (to_tsvector('german', content)) STORED,
  UNIQUE (source_id, chunk_index)
);

CREATE INDEX IF NOT EXISTS rag_chunks_tsv_idx ON rag_chunks USING gin (tsv);
