/*
 * Composition of document answering: retrieval, relevance gate and generation.
 * The only place that builds the production pieces.
 */
import { noopLogger, type EventLogger } from "../observability/logger";
import { RagConfigError, type RagConfig } from "./config";
import { createOpenAIEmbedder } from "./embeddings";
import {
  createAnswerGenerator,
  type AnswerGenerator,
  type GenerateOptions,
  type GroundedAnswer,
  type RelevanceGate,
} from "./generate";
import { createRetriever, type Retriever } from "./retrieve";
import { createPgChunkSearch, createPool } from "./store";

export type DocumentAnswerer = (question: string, options?: GenerateOptions) => Promise<GroundedAnswer>;

export function createDocumentAnswerer({
  retrieve,
  generate,
}: {
  readonly retrieve: Retriever;
  readonly generate: AnswerGenerator;
}): DocumentAnswerer {
  return async (question, options = {}) => generate(question, await retrieve(question, options), options);
}

/**
 * Undefined while RAG is disabled. Enabled RAG needs a relevance gate that has
 * been evaluated on retrieval results; without one, startup fails rather than
 * answering from whatever happens to be nearest. The application configures none:
 * the final evaluation did not support enabling RAG (docs/evaluation.md).
 */
export function createRagRuntime(
  config: RagConfig,
  { gate, log = noopLogger }: { readonly gate?: RelevanceGate; readonly log?: EventLogger } = {},
): { readonly documents: DocumentAnswerer; close(): Promise<void> } | undefined {
  if (!config.enabled) return undefined;
  if (gate === undefined) {
    throw new RagConfigError("RAG_ENABLED=true requires an evaluated relevance gate, and none is configured");
  }
  const pool = createPool(config.databaseUrl);
  const retrieve = createRetriever({
    search: createPgChunkSearch(pool),
    embed: createOpenAIEmbedder({ log }),
    topK: config.topK,
    log,
  });
  return {
    documents: createDocumentAnswerer({ retrieve, generate: createAnswerGenerator({ gate }) }),
    close: () => pool.end(),
  };
}
