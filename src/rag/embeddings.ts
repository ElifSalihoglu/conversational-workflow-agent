/*
 * Batch embeddings with the OpenAI SDK. Each batch is one request under the
 * shared reliability layer (timeout and retries from OPENAI_*), and every
 * returned vector is validated before anything uses it.
 */
import type OpenAI from "openai";
import { getOpenAIClient } from "../llm/openai";
import {
  LlmCallFailure,
  callWithReliability,
  resolveLlmConfig,
  type LlmCallContext,
  type LlmErrorCategory,
  type ReliabilityDeps,
} from "../llm/reliability";
import { elapsedMs, noopLogger, type EventLogger } from "../observability/logger";
import { EMBEDDING_DIMENSIONS, EMBEDDING_MODEL } from "./config";

/** Inputs per request; at about 500 tokens per chunk far below the API limits. */
export const EMBEDDING_BATCH_SIZE = 100;

/** One vector per text, in the order of the texts. `call` carries the logger and deadline of a chat turn. */
export type Embedder = (texts: readonly string[], call?: LlmCallContext) => Promise<number[][]>;

export class EmbeddingError extends Error {
  /** Why the request failed; "invalid_output" for a response that cannot be used. */
  readonly category: LlmErrorCategory;

  constructor(message: string, options?: { cause?: unknown; category?: LlmErrorCategory }) {
    super(message, options);
    this.name = "EmbeddingError";
    this.category = options?.category ?? "invalid_output";
  }
}

export function assertEmbedding(vector: unknown): asserts vector is number[] {
  if (!Array.isArray(vector) || vector.length !== EMBEDDING_DIMENSIONS || !vector.every(Number.isFinite)) {
    throw new EmbeddingError(`Expected an embedding of ${EMBEDDING_DIMENSIONS} finite numbers`);
  }
}

export function createOpenAIEmbedder({
  client,
  log = noopLogger,
  deps,
}: {
  readonly client?: Pick<OpenAI, "embeddings">;
  readonly log?: EventLogger;
  readonly deps?: ReliabilityDeps;
} = {}): Embedder {
  const config = resolveLlmConfig();

  async function embedBatch(input: string[], call: LlmCallContext): Promise<number[][]> {
    const logger = call.log ?? log;
    const openai = client ?? getOpenAIClient();
    const start = performance.now();
    let result;
    try {
      result = await callWithReliability(
        ({ signal, timeoutMs }) =>
          openai.embeddings.create(
            { model: EMBEDDING_MODEL, input, encoding_format: "float" },
            { signal, timeout: timeoutMs, maxRetries: 0 },
          ),
        { config, deadline: call.deadline, log: logger, component: "embeddings", ...(deps ? { deps } : {}) },
      );
    } catch (error) {
      if (!(error instanceof LlmCallFailure)) throw error;
      const { category, attempts, status } = error;
      logger.error("llm.embedding", { outcome: "error", category, attempts, status });
      throw new EmbeddingError(`Embedding request failed (${category})`, { cause: error.cause, category });
    }

    const { data, usage } = result.value;
    const byIndex = new Map<number, number[]>();
    for (const item of data) {
      assertEmbedding(item.embedding);
      byIndex.set(item.index, item.embedding);
    }
    const vectors = input.map((_, index) => byIndex.get(index)).filter((vector) => vector !== undefined);
    if (data.length !== input.length || vectors.length !== input.length) {
      throw new EmbeddingError(`Expected ${input.length} embeddings, one per input, got ${data.length}`);
    }
    logger.info("llm.embedding", {
      outcome: "ok",
      model: EMBEDDING_MODEL,
      inputs: input.length,
      attempts: result.attempts,
      latencyMs: elapsedMs(start),
      inputTokens: usage?.prompt_tokens ?? null,
    });
    return vectors;
  }

  return async (texts, call = {}) => {
    const vectors: number[][] = [];
    for (let i = 0; i < texts.length; i += EMBEDDING_BATCH_SIZE) {
      vectors.push(...(await embedBatch(texts.slice(i, i + EMBEDDING_BATCH_SIZE), call)));
    }
    return vectors;
  };
}
