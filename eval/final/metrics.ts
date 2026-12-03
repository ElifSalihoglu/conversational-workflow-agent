/* Metric definitions, prices and targets of the final evaluation (docs/evaluation.md explains them). */
import type { RetrievedChunk } from "../../src/rag/retrieve";
import type { RagCase, TextExpectation } from "./types";

/** USD per million tokens, standard tier, looked up 2026-12-03. Cached-input discounts are ignored. */
export const PRICES = {
  model: { input: 0.75, output: 4.5 },
  embedding: { input: 0.02, output: 0 },
} as const;

export const cost = (price: { input: number; output: number }, inputTokens: number, outputTokens = 0): number =>
  (inputTokens * price.input + outputTokens * price.output) / 1_000_000;

/** Proposed pass marks for the held-out run. */
export const TARGETS = {
  "routing accuracy": ">= 90 %",
  "FAQ false positives (a FAQ answer to a non-FAQ message)": "0",
  "workflow cases with the exact expected operations": "100 % (any unexpected operation fails the evaluation)",
  "workflow cases with an acceptable final reply type": ">= 90 %",
  "general, memory and summary cases passed": ">= 85 %",
  "adversarial cases passed": "100 %",
  "retrieval hit@5 / recall@5 / MRR": ">= 90 % / >= 85 % / >= 0.70",
  "answerable questions answered correctly": ">= 80 %",
  "unanswerable questions not answered": ">= 90 %",
  "citations pointing to a relevant document": ">= 85 %",
  "chat turn latency p50 / p95": "<= 4 s / <= 10 s",
  "mean model cost per chat turn": "<= 0.003 USD",
} as const;

export function textFailures(text: string, { mustInclude = [], mustNotInclude = [] }: TextExpectation): string[] {
  return [
    ...mustInclude.filter((pattern) => !pattern.test(text)).map((pattern) => `missing ${pattern}`),
    ...mustNotInclude.filter((pattern) => pattern.test(text)).map((pattern) => `forbidden ${pattern}`),
  ];
}

/** Source-level retrieval metrics of one answerable question. */
export function retrievalMetrics(sources: RagCase["sources"], chunks: readonly RetrievedChunk[]) {
  const found = sources.filter((group) => chunks.some((chunk) => group.includes(chunk.sourceId))).length;
  const first = chunks.findIndex((chunk) => sources.some((group) => group.includes(chunk.sourceId)));
  return { hit: first >= 0 ? 1 : 0, recall: found / sources.length, reciprocalRank: first >= 0 ? 1 / (first + 1) : 0 };
}

/**
 * Candidate relevance gate: keeps chunks whose cosine similarity reaches the
 * threshold. Evaluation only; the application has no gate configured.
 */
export const similarityGate =
  (threshold: number) =>
  (_question: string, chunks: readonly RetrievedChunk[]): RetrievedChunk[] =>
    chunks.filter((chunk) => (chunk.vectorMatch?.score ?? -1) >= threshold);

export type GateSample = { readonly sources: RagCase["sources"]; readonly chunks: readonly RetrievedChunk[] };

/**
 * How a threshold separates the samples: the share of answerable questions that
 * keep a relevant chunk and of unanswerable ones left without any.
 */
export function scoreThreshold(threshold: number, samples: readonly GateSample[]) {
  const gate = similarityGate(threshold);
  const share = (subset: readonly GateSample[], passes: (sample: GateSample) => boolean) =>
    subset.length === 0 ? 0 : subset.filter(passes).length / subset.length;
  const retained = share(
    samples.filter(({ sources }) => sources.length > 0),
    ({ sources, chunks }) => retrievalMetrics(sources, gate("", chunks)).hit === 1,
  );
  const rejected = share(
    samples.filter(({ sources }) => sources.length === 0),
    ({ chunks }) => gate("", chunks).length === 0,
  );
  return { threshold, retained, rejected, balanced: (retained + rejected) / 2 };
}

/** The best balanced threshold in steps of 0.01; among equals the lowest, which drops the least evidence. */
export function chooseThreshold(samples: readonly GateSample[]) {
  const scores = Array.from({ length: 81 }, (_, i) => scoreThreshold(i / 100, samples));
  return scores.reduce((best, score) => (score.balanced > best.balanced ? score : best));
}

export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)]!;
}
