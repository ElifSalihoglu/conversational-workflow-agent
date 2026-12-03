/*
 * Hybrid retrieval: German full-text search and exact cosine vector search,
 * fused with RRF. Independent of chat and workflow code. Retrieval applies no
 * relevance threshold: vector search returns its nearest chunks however distant.
 *
 * Neither the query nor chunk content is ever logged.
 */
import { REDACTED, sanitizeForGeneration } from "../conversation/sanitize";
import { classifyLlmError, llmErrorCategory, type LlmCallContext, type LlmErrorCategory } from "../llm/reliability";
import { describeError, elapsedMs, noopLogger, type EventLogger } from "../observability/logger";
import { DEFAULT_RAG_TOP_K } from "./config";
import { assertEmbedding, type Embedder } from "./embeddings";
import { reciprocalRankFusion } from "./rrf";
import type { ChunkSearch, SearchHit } from "./store";

export const CANDIDATES_PER_METHOD = 20;
export const MAX_QUERY_CHARS = 1_000;

export type Match = { readonly rank: number; readonly score: number };

export type RetrievedChunk = Omit<SearchHit, "score"> & {
  /** RRF score. */
  readonly score: number;
  /** `score` is ts_rank_cd. Null if full-text search did not return the chunk. */
  readonly textMatch: Match | null;
  /** `score` is cosine similarity. Null if vector search did not return the chunk. */
  readonly vectorMatch: Match | null;
};

export type RetrieveOptions = {
  /** Values known to be sensitive, removed from the query wherever they occur. */
  readonly secrets?: readonly string[];
  /** Logger and shared deadline of the surrounding turn. */
  readonly call?: LlmCallContext;
};

/** Best first. Empty when the query has nothing to search for or nothing is found. */
export type Retriever = (query: string, options?: RetrieveOptions) => Promise<RetrievedChunk[]>;

/** Retrieval could not be completed; never a partial result. The message carries no query or content. */
export class RetrievalError extends Error {
  readonly stage: "embedding" | "database";
  /** The LLM failure category of the embedding stage; undefined for the database. */
  readonly category: LlmErrorCategory | undefined;
  constructor(stage: "embedding" | "database", cause: unknown) {
    super(`Retrieval failed (${stage})`, { cause });
    this.name = "RetrievalError";
    this.stage = stage;
    this.category = stage === "embedding" ? (llmErrorCategory(cause) ?? classifyLlmError(cause)) : undefined;
  }
}

/**
 * The query as it may leave the process: identifiers and credentials removed
 * (without a placeholder, which full-text search would require to match), no
 * control characters, bounded length. Empty if no letter or digit remains.
 */
export function sanitizeQuery(query: string, secrets: readonly string[] = []): string {
  const text = sanitizeForGeneration(query.normalize("NFC"), secrets)
    .text.replaceAll(REDACTED, " ")
    .replace(/[\p{Cc}\p{Cs}\s]+/gu, " ")
    .trim()
    .slice(0, MAX_QUERY_CHARS)
    // Cutting may split a surrogate pair.
    .replace(/\p{Cs}/gu, "")
    .trim();
  return /[\p{L}\p{N}]/u.test(text) ? text : "";
}

export function createRetriever({
  search,
  embed,
  topK = DEFAULT_RAG_TOP_K,
  log = noopLogger,
}: {
  readonly search: ChunkSearch;
  readonly embed: Embedder;
  readonly topK?: number;
  readonly log?: EventLogger;
}): Retriever {
  if (!Number.isInteger(topK) || topK < 1) throw new RangeError("topK must be a positive integer");

  return async (query, { secrets = [], call } = {}) => {
    const logger = call?.log ?? log;
    const during = async <T>(stage: RetrievalError["stage"], operation: () => Promise<T>): Promise<T> => {
      try {
        return await operation();
      } catch (error) {
        logger.error("rag.retrieval_failed", { stage, ...describeError(error) });
        throw new RetrievalError(stage, error);
      }
    };
    const start = performance.now();
    const text = sanitizeQuery(query, secrets);
    if (text === "") {
      logger.info("rag.retrieval", { outcome: "empty_query", textCandidates: 0, vectorCandidates: 0, results: 0 });
      return [];
    }

    const [textHits, vectorHits] = await Promise.all([
      during("database", () => search.searchText(text, CANDIDATES_PER_METHOD)),
      during("embedding", async () => {
        const [embedding] = await embed([text], call);
        assertEmbedding(embedding);
        return embedding;
      }).then((embedding) => during("database", () => search.searchVector(embedding, CANDIDATES_PER_METHOD))),
    ]);

    const results = reciprocalRankFusion([textHits, vectorHits])
      .slice(0, topK)
      .map(({ score, matches: [fromText, fromVector] }): RetrievedChunk => {
        const { score: _, ...chunk } = (fromText ?? fromVector)!.item;
        return {
          ...chunk,
          score,
          textMatch: fromText ? { rank: fromText.rank, score: fromText.item.score } : null,
          vectorMatch: fromVector ? { rank: fromVector.rank, score: fromVector.item.score } : null,
        };
      });
    logger.info("rag.retrieval", {
      outcome: results.length > 0 ? "ok" : "no_results",
      textCandidates: textHits.length,
      vectorCandidates: vectorHits.length,
      results: results.length,
      latencyMs: elapsedMs(start),
    });
    return results;
  };
}
