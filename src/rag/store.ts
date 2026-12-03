/*
 * Chunk storage in PostgreSQL + pgvector (schema: db/migrations/001_rag.sql).
 * The only module that talks to the database.
 */
import pg from "pg";
import { assertEmbedding } from "./embeddings";
import type { SourceType } from "./load";

export type StoredChunk = {
  readonly chunkIndex: number;
  readonly sourceType: SourceType;
  readonly content: string;
  readonly contentHash: string;
  readonly metadata: Readonly<Record<string, string | number | readonly string[]>>;
  readonly embedding: readonly number[];
};

export type ReplaceResult = {
  /** Rows inserted or changed; unchanged rows are not rewritten. */
  readonly written: number;
  /** Obsolete rows removed. */
  readonly deleted: number;
};

export type ChunkStore = {
  /** Number of stored chunks per source id. */
  countBySource(): Promise<Map<string, number>>;
  /** Stored embeddings for those of the content hashes that exist, from any source. */
  findEmbeddings(contentHashes: readonly string[]): Promise<Map<string, number[]>>;
  /** Makes `chunks` (indices 0..n-1) the whole content of a source, atomically. */
  replaceSource(sourceId: string, chunks: readonly StoredChunk[]): Promise<ReplaceResult>;
};

export type SearchHit = {
  readonly sourceId: string;
  readonly chunkIndex: number;
  readonly sourceType: SourceType;
  readonly content: string;
  readonly metadata: StoredChunk["metadata"];
  /** Of the search method that returned the hit; higher is better. */
  readonly score: number;
};

/** Both searches return at most `limit` hits, best first, ties in source id and chunk index order. */
export type ChunkSearch = {
  /** German full-text search; the score is ts_rank_cd. */
  searchText(query: string, limit: number): Promise<SearchHit[]>;
  /** Exact (sequential) nearest neighbours; the score is cosine similarity. */
  searchVector(embedding: readonly number[], limit: number): Promise<SearchHit[]>;
};

const HIT_COLUMNS = `source_id AS "sourceId", chunk_index AS "chunkIndex", source_type AS "sourceType", content, metadata`;

const TEXT_SEARCH = `
  SELECT ${HIT_COLUMNS}, ts_rank_cd(tsv, query)::float8 AS score
  FROM rag_chunks, websearch_to_tsquery('german', $1) AS query
  WHERE tsv @@ query
  ORDER BY score DESC, source_id COLLATE "C", chunk_index
  LIMIT $2`;

const VECTOR_SEARCH = `
  SELECT ${HIT_COLUMNS}, (1 - (embedding <=> $1::vector))::float8 AS score
  FROM rag_chunks
  ORDER BY embedding <=> $1::vector, source_id COLLATE "C", chunk_index
  LIMIT $2`;

export function createPgChunkSearch(pool: Pick<pg.Pool, "query">): ChunkSearch {
  return {
    async searchText(query, limit) {
      return (await pool.query<SearchHit>(TEXT_SEARCH, [query, limit])).rows;
    },
    async searchVector(embedding, limit) {
      assertEmbedding(embedding);
      return (await pool.query<SearchHit>(VECTOR_SEARCH, [JSON.stringify(embedding), limit])).rows;
    },
  };
}

export function createPool(databaseUrl: string): pg.Pool {
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    max: 4,
    connectionTimeoutMillis: 5_000,
    // A hanging statement fails instead of blocking its caller.
    statement_timeout: 10_000,
  });
  // Without a listener a dropped idle connection would crash the process; the pool replaces it.
  pool.on("error", (error) => console.error(`Idle database connection failed (${error.name})`));
  return pool;
}

const UPSERT = `
  INSERT INTO rag_chunks (source_id, chunk_index, source_type, content, content_hash, metadata, embedding)
  VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::vector)
  ON CONFLICT (source_id, chunk_index) DO UPDATE SET
    source_type = EXCLUDED.source_type,
    content = EXCLUDED.content,
    content_hash = EXCLUDED.content_hash,
    metadata = EXCLUDED.metadata,
    embedding = EXCLUDED.embedding
  WHERE (rag_chunks.source_type, rag_chunks.content, rag_chunks.content_hash, rag_chunks.metadata)
    IS DISTINCT FROM (EXCLUDED.source_type, EXCLUDED.content, EXCLUDED.content_hash, EXCLUDED.metadata)`;

export function createPgChunkStore(pool: Pick<pg.Pool, "query" | "connect">): ChunkStore {
  return {
    async countBySource() {
      const { rows } = await pool.query<{ source_id: string; count: number }>(
        "SELECT source_id, count(*)::int AS count FROM rag_chunks GROUP BY source_id",
      );
      return new Map(rows.map((row) => [row.source_id, row.count]));
    },

    async findEmbeddings(contentHashes) {
      const { rows } = await pool.query<{ content_hash: string; embedding: string }>(
        `SELECT DISTINCT ON (content_hash) content_hash, embedding::text AS embedding
         FROM rag_chunks WHERE content_hash = ANY($1::text[])`,
        [contentHashes],
      );
      return new Map(
        rows.map((row) => {
          const embedding: unknown = JSON.parse(row.embedding);
          assertEmbedding(embedding);
          return [row.content_hash, embedding];
        }),
      );
    },

    async replaceSource(sourceId, chunks) {
      for (const chunk of chunks) assertEmbedding(chunk.embedding);
      const client = await pool.connect();
      let broken = false;
      try {
        await client.query("BEGIN");
        // Concurrent ingestions of the same source run one after the other.
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [sourceId]);
        let written = 0;
        for (const chunk of chunks) {
          const result = await client.query(UPSERT, [
            sourceId,
            chunk.chunkIndex,
            chunk.sourceType,
            chunk.content,
            chunk.contentHash,
            JSON.stringify(chunk.metadata),
            // pgvector's text form.
            JSON.stringify(chunk.embedding),
          ]);
          written += result.rowCount ?? 0;
        }
        const removed = await client.query("DELETE FROM rag_chunks WHERE source_id = $1 AND chunk_index >= $2", [
          sourceId,
          chunks.length,
        ]);
        await client.query("COMMIT");
        return { written, deleted: removed.rowCount ?? 0 };
      } catch (error) {
        // If even the rollback fails, the connection is discarded; the original error is the one reported.
        await client.query("ROLLBACK").catch(() => {
          broken = true;
        });
        throw error;
      } finally {
        client.release(broken);
      }
    },
  };
}
