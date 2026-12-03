/*
 * Offline part of the final evaluation: checks the datasets against the shipped
 * knowledge base and estimates paid calls, tokens and cost. It builds the real
 * requests with a recording client, so nothing leaves the process.
 */
import { fileURLToPath } from "node:url";
import type OpenAI from "openai";
import { abschlagInterpreterSpec } from "../../src/app/abschlagInterpreter";
import { generateGeneralReply } from "../../src/llm/conversation";
import { routeMessage } from "../../src/llm/router";
import { summarizeConversation } from "../../src/llm/summarizer";
import { interpretWorkflowTurn } from "../../src/llm/workflowInterpreter";
import { chunkDocuments, estimateTokens } from "../../src/rag/chunk";
import { createAnswerGenerator } from "../../src/rag/generate";
import { loadKnowledgeBase } from "../../src/rag/load";
import { loadProvenance } from "../../src/rag/provenance";
import type { RetrievedChunk } from "../../src/rag/retrieve";
import { cost, PRICES } from "./metrics";
import type { EvalDataset } from "./types";

export async function loadChunks() {
  const root = fileURLToPath(new URL("../../knowledge-base", import.meta.url));
  const manifest = fileURLToPath(new URL("../../knowledge-sources/manifest.json", import.meta.url));
  const { documents, skipped } = await loadKnowledgeBase(root, await loadProvenance(manifest));
  if (skipped.length > 0) throw new Error(`Knowledge files skipped: ${skipped.map((s) => s.sourceId).join(", ")}`);
  return chunkDocuments(documents);
}

type Chunks = Awaited<ReturnType<typeof loadChunks>>;

/** Problems in the datasets; empty if they are consistent with each other and the corpus. */
export function validateDatasets(datasets: Readonly<Record<string, EvalDataset>>, chunks: Chunks): string[] {
  const problems: string[] = [];
  const text = new Map<string, string>();
  for (const { pageContent, metadata } of chunks) {
    text.set(metadata.sourceId, `${text.get(metadata.sourceId) ?? ""}\n${pageContent}`);
  }
  const ids = new Set<string>();
  const inputs = new Map<string, string>();
  for (const [split, dataset] of Object.entries(datasets)) {
    for (const suite of Object.values(dataset)) {
      for (const { id } of suite) {
        if (ids.has(id)) problems.push(`duplicate id ${id}`);
        ids.add(id);
      }
    }
    // The same input must not appear in both splits.
    const own = [
      ...dataset.routing.map((c) => `routing:${c.message}`),
      ...dataset.workflows.map((c) => `workflow:${c.turns.join("|")}`),
      ...dataset.general.map((c) => `general:${JSON.stringify(c.input)}`),
      ...dataset.rag.map((c) => `rag:${c.question}`),
    ];
    for (const input of own) {
      const other = inputs.get(input.toLowerCase());
      if (other !== undefined && other !== split) problems.push(`in both splits: ${input}`);
      inputs.set(input.toLowerCase(), split);
    }
    for (const { id, sources, mustInclude = [] } of dataset.rag) {
      const listed = sources.flat();
      for (const source of listed) if (!text.has(source)) problems.push(`${id}: unknown source ${source}`);
      // Every expected fact must be findable in a listed source (not for yes/no wording patterns).
      for (const pattern of mustInclude) {
        if (listed.length > 0 && !listed.some((source) => pattern.test(text.get(source) ?? ""))) {
          problems.push(`${id}: ${pattern} is in none of ${listed.join(", ")}`);
        }
      }
    }
  }
  return problems;
}

/**
 * Characters per token of a whole request (instructions, input and schema),
 * set from router requests logged by the running app (846 input tokens).
 */
const CHARS_PER_REQUEST_TOKEN = 3.4;
/** Assumed output tokens per call, reasoning included; observed live: router 44 to 71, conversation 37 to 78. */
const EXPECTED_OUTPUT = { router: 80, interpreter: 90, conversation: 200, summarizer: 250, rag_answer: 250 } as const;
/** The components' max_output_tokens. */
const MAX_OUTPUT = { router: 1024, interpreter: 1024, conversation: 700, summarizer: 700, rag_answer: 1024 } as const;
const MAX_ATTEMPTS = 3;

type Component = keyof typeof EXPECTED_OUTPUT;

/** The input tokens of one typical request per component, from the production prompts. */
export async function requestSizes(chunks: Chunks): Promise<Record<Component, number>> {
  let chars = 0;
  const client = {
    responses: {
      parse: async (params: { instructions: string; input: string; text: { format: object } }) => {
        chars = params.instructions.length + params.input.length + JSON.stringify(params.text.format).length;
        return { status: "completed", output: [], output_parsed: { intent: "UNCLEAR", kind: "UNCLEAR", outcome: "DECLINE", reply: null, faqId: null, requestedAmount: null, summary: "", citationIds: [], answer: "" } };
      },
    },
  } as unknown as OpenAI;
  const measure = async (request: () => Promise<unknown>) => {
    await request();
    return Math.ceil(chars / CHARS_PER_REQUEST_TOKEN);
  };
  const message = "Wie oft kann ich meinen Abschlag im Jahr anpassen und ab wann gilt das?";
  const exchange = [
    { role: "user" as const, content: "x".repeat(150) },
    { role: "assistant" as const, content: "x".repeat(450) },
  ];
  const context = [...exchange, ...exchange];
  const evidence = chunks.slice(0, 5).map(
    ({ pageContent, metadata }): RetrievedChunk => {
      const { sourceId, sourceType, chunkIndex, contentHash: _, ...rest } = metadata;
      return { sourceId, sourceType, chunkIndex, content: pageContent, metadata: rest as RetrievedChunk["metadata"], score: 1, textMatch: null, vectorMatch: null };
    },
  );
  return {
    router: await measure(() => routeMessage(message, client, {}, exchange)),
    interpreter: await measure(() =>
      interpretWorkflowTurn(message, { workflow: "CHANGE_ABSCHLAG", awaiting: "amount", executionOnHold: false, recentConversation: context }, abschlagInterpreterSpec, client),
    ),
    conversation: await measure(() => generateGeneralReply({ message, context }, client)),
    summarizer: await measure(() => summarizeConversation({ summary: "x".repeat(400), messages: [...context, ...exchange] }, client)),
    rag_answer: await measure(() => createAnswerGenerator({ gate: (_, found) => found, client })(message, evidence)),
  };
}

/** Planned calls per component: what a run is expected to make, and the most it can make without retries. */
export function planCalls(dataset: EvalDataset) {
  const turns = (cases: readonly { readonly turns: readonly string[] }[]) => cases.reduce((sum, c) => sum + c.turns.length, 0);
  const workflowTurns = turns(dataset.workflows);
  const memoryTurns = turns(dataset.memory);
  const summaries = dataset.memory.filter((c) => c.needsSummary).length;
  const expected: Record<Component, number> = {
    router: dataset.routing.length + dataset.workflows.length + memoryTurns,
    interpreter: workflowTurns - dataset.workflows.length,
    conversation: dataset.general.length + memoryTurns,
    summarizer: dataset.summaries.length + summaries,
    rag_answer: dataset.rag.length,
  };
  // A turn can add a general answer to routing or interpreting; memory turns can each summarize.
  const most: Record<Component, number> = {
    ...expected,
    router: dataset.routing.length + workflowTurns + memoryTurns,
    interpreter: workflowTurns + memoryTurns,
    conversation: dataset.general.length + memoryTurns + workflowTurns,
    summarizer: dataset.summaries.length + memoryTurns,
  };
  return { expected, most };
}

export async function estimate(dataset: EvalDataset, chunks: Chunks) {
  const sizes = await requestSizes(chunks);
  const { expected, most } = planCalls(dataset);
  const rows = (Object.keys(sizes) as Component[]).map((component) => ({
    component,
    calls: expected[component],
    inputTokens: expected[component] * sizes[component],
    outputTokens: expected[component] * EXPECTED_OUTPUT[component],
    usd: cost(PRICES.model, expected[component] * sizes[component], expected[component] * EXPECTED_OUTPUT[component]),
  }));
  // The corpus is embedded once per run, one request per document, plus one query per retrieval case.
  const corpusTokens = dataset.rag.length === 0 ? 0 : Math.ceil(chunks.reduce((sum, c) => sum + estimateTokens(c.pageContent), 0));
  const queryTokens = Math.ceil(dataset.rag.reduce((sum, c) => sum + estimateTokens(c.question), 0));
  const embeddingCalls = dataset.rag.length === 0 ? 0 : new Set(chunks.map((c) => c.metadata.sourceId)).size + dataset.rag.length;
  rows.push({
    component: "embeddings" as Component,
    calls: embeddingCalls,
    inputTokens: corpusTokens + queryTokens,
    outputTokens: 0,
    usd: cost(PRICES.embedding, corpusTokens + queryTokens),
  });
  const sum = (key: "calls" | "inputTokens" | "outputTokens" | "usd") => rows.reduce((total, row) => total + row[key], 0);
  // Ceiling: the most calls, each retried to the limit, with twice the typical input and the full output budget.
  const ceiling = (Object.keys(sizes) as Component[]).reduce(
    (total, component) => total + MAX_ATTEMPTS * cost(PRICES.model, most[component] * sizes[component] * 2, most[component] * MAX_OUTPUT[component]),
    MAX_ATTEMPTS * cost(PRICES.embedding, corpusTokens + queryTokens),
  );
  const maxCalls = MAX_ATTEMPTS * (Object.values(most).reduce((a, b) => a + b, 0) + embeddingCalls);
  return {
    rows,
    sizes,
    expected: { calls: sum("calls"), inputTokens: sum("inputTokens"), outputTokens: sum("outputTokens"), usd: sum("usd") },
    ceiling: { calls: maxCalls, usd: ceiling },
  };
}
