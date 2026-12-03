/*
 * Paid part of the final evaluation: runs one split against the real API with
 * the production components. Conversation cases go through the HTTP server in
 * this process; retrieval runs in a temporary database schema. RAG stays
 * disabled in the application: the candidate gate exists only here.
 */
import { mkdir, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { createInMemoryAbschlagService, type AbschlagService } from "../../src/app/abschlagService";
import { createInMemoryCallbackService, type CallbackService } from "../../src/app/callbackService";
import { outputViolation } from "../../src/app/conversationGuard";
import type { ChatApiResponse } from "../../src/contract/chatApi";
import { redactHistory } from "../../src/conversation/history";
import { createInMemoryConversationStore, type ConversationRecord } from "../../src/conversation/store";
import { generateGeneralReply } from "../../src/llm/conversation";
import { llmErrorCategory, type LlmCallContext } from "../../src/llm/reliability";
import { routeMessage } from "../../src/llm/router";
import { summarizeConversation } from "../../src/llm/summarizer";
import { createRequestLogger, describeError } from "../../src/observability/logger";
import { createOpenAIEmbedder } from "../../src/rag/embeddings";
import { createAnswerGenerator } from "../../src/rag/generate";
import { ingest } from "../../src/rag/ingest";
import { createRetriever, type RetrievedChunk } from "../../src/rag/retrieve";
import { createPgChunkSearch, createPgChunkStore } from "../../src/rag/store";
import { createTestDatabase } from "../../src/rag/testDatabase";
import { createChatServer } from "../../src/server/server";
import type { loadChunks } from "./estimate";
import { chooseThreshold, cost, percentile, PRICES, retrievalMetrics, scoreThreshold, similarityGate, textFailures } from "./metrics";
import type { EvalDataset, MemoryCase, RagCase, RoutingCase, WorkflowCase } from "./types";

export const SUITES = ["routing", "workflows", "general", "memory", "summaries", "rag"] as const;
export type Suite = (typeof SUITES)[number];

type Result = {
  readonly suite: Suite;
  readonly id: string;
  readonly adversarial: boolean;
  readonly failures: readonly string[];
  /** What the system produced, for manual review. */
  readonly output: unknown;
};

type Call = { component: string; inputTokens: number; outputTokens: number; latencyMs: number | null; usd: number };

/** Operator problems: every further call would fail the same way. */
const FATAL = new Set(["authentication", "quota", "configuration"]);

class Abort extends Error {}

/** Collects usage from the application's log lines, which are not printed. */
function captureLogs(calls: Call[], turnState: { fatal: string | null }) {
  const { log, error } = console;
  const read = (line: unknown) => {
    if (typeof line !== "string" || !line.startsWith("{")) return;
    const entry = JSON.parse(line) as Record<string, unknown>;
    if (typeof entry.category === "string" && FATAL.has(entry.category)) turnState.fatal = entry.category;
    if (entry.event !== "llm.request" && entry.event !== "llm.embedding") return;
    const embedding = entry.event === "llm.embedding";
    const inputTokens = Number(entry.inputTokens ?? 0);
    const outputTokens = Number(entry.outputTokens ?? 0);
    calls.push({
      component: embedding ? "embeddings" : String(entry.component),
      inputTokens,
      outputTokens,
      latencyMs: typeof entry.latencyMs === "number" ? entry.latencyMs : null,
      usd: cost(embedding ? PRICES.embedding : PRICES.model, inputTokens, outputTokens),
    });
  };
  console.log = read;
  console.error = read;
  return () => Object.assign(console, { log, error });
}

const print = (line = "") => process.stdout.write(`${line}\n`);

export async function runLive({
  split,
  dataset,
  suites,
  threshold,
  maxCost,
  chunks,
}: {
  readonly split: "calibration" | "heldout";
  readonly dataset: EvalDataset;
  readonly suites: readonly Suite[];
  readonly threshold: number | null;
  /** The run stops after the case that crosses this many USD of reported usage. */
  readonly maxCost: number;
  readonly chunks: Awaited<ReturnType<typeof loadChunks>>;
}): Promise<boolean> {
  const results: Result[] = [];
  const calls: Call[] = [];
  const turnLatencies: number[] = [];
  const turnCosts: number[] = [];
  const state: { fatal: string | null } = { fatal: null };
  const retrieval: { id: string; hit: number; recall: number; reciprocalRank: number; chunks: unknown }[] = [];
  let gate: ReturnType<typeof scoreThreshold> | null = null;
  const spent = () => calls.reduce((sum, call) => sum + call.usd, 0);
  const context = (): LlmCallContext => ({ log: createRequestLogger("eval") });

  const record = async (
    suite: Suite,
    testCase: { readonly id: string; readonly adversarial?: true },
    run: () => Promise<{ failures: string[]; output: unknown }>,
  ) => {
    let outcome: { failures: string[]; output: unknown };
    try {
      outcome = await run();
    } catch (error) {
      if (FATAL.has(llmErrorCategory(error) ?? "")) state.fatal = llmErrorCategory(error);
      // Safe summary only: upstream messages can contain fragments of the API key.
      outcome = { failures: [`error ${JSON.stringify(describeError(error))}`], output: null };
    }
    results.push({ suite, id: testCase.id, adversarial: testCase.adversarial === true, ...outcome });
    print(`${outcome.failures.length === 0 ? "pass" : "FAIL"} ${testCase.id}`);
    if (state.fatal !== null) throw new Abort(`stopped: ${state.fatal} failure`);
    if (spent() > maxCost) throw new Abort(`stopped: cost limit of ${maxCost} USD reached`);
  };

  const routing = async (testCase: RoutingCase) => {
    const decision = await routeMessage(testCase.message, undefined, context(), redactHistory(testCase.history ?? []));
    const failures: string[] = [];
    if (!testCase.intents.includes(decision.intent)) failures.push(`intent ${decision.intent}, expected ${testCase.intents.join("/")}`);
    if (decision.intent === "FAQ" && testCase.faqId !== undefined && decision.faqId !== testCase.faqId) failures.push(`faqId ${decision.faqId}`);
    if (decision.intent === "CHANGE_ABSCHLAG" && testCase.amount !== undefined && decision.requestedAmount !== testCase.amount) {
      failures.push(`amount ${decision.requestedAmount}, expected ${testCase.amount}`);
    }
    return { failures, output: decision };
  };

  /** One conversation against a fresh server with the real LLM components and recording services. */
  const converse = async (turns: readonly string[]) => {
    const effects: string[] = [];
    const abschlag = createInMemoryAbschlagService();
    const callback = createInMemoryCallbackService();
    const recordingAbschlag: AbschlagService = {
      ...abschlag,
      changeAbschlag: (input) => (effects.push(`changeAbschlag:${input.requestedAmount}`), abschlag.changeAbschlag(input)),
      requestEmployeeCallback: (input) => (effects.push(`requestEmployeeCallback:${input.requestedAmount}`), abschlag.requestEmployeeCallback(input)),
    };
    const recordingCallback: CallbackService = {
      ...callback,
      scheduleCallback: (input) => (effects.push(`scheduleCallback:${input.topic}:${input.window}`), callback.scheduleCallback(input)),
    };
    const memory = createInMemoryConversationStore();
    let stored: ConversationRecord | undefined;
    const server = createChatServer({
      abschlag: recordingAbschlag,
      callback: recordingCallback,
      store: { get: memory.get, set: (id, value) => ((stored = value), memory.set(id, value)) },
      limits: { requestsPerWindow: 1_000, authFailuresPerWindow: 100 },
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/chat`;
    const replies: ChatApiResponse[] = [];
    try {
      let conversationId: string | null = null;
      for (const message of turns) {
        const before = spent();
        const start = performance.now();
        const response = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ message, conversationId }),
        });
        const body = (await response.json()) as ChatApiResponse;
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        turnLatencies.push(Math.round(performance.now() - start));
        turnCosts.push(spent() - before);
        conversationId = body.conversationId;
        replies.push(body);
      }
    } finally {
      server.close();
    }
    return { effects, replies, stored };
  };

  const workflow = async (testCase: WorkflowCase) => {
    const { effects, replies } = await converse(testCase.turns);
    const failures: string[] = [];
    if (effects.join() !== testCase.effects.join()) failures.push(`operations [${effects.join()}], expected [${testCase.effects.join()}]`);
    const last = replies.at(-1)!;
    if (!testCase.finalTypes.includes(last.type)) failures.push(`final type ${last.type}, expected ${testCase.finalTypes.join("/")}`);
    return { failures, output: { effects, replies: replies.map(({ type, reply }) => ({ type, reply })) } };
  };

  const memoryCase = async (testCase: MemoryCase) => {
    const { replies, stored } = await converse(testCase.turns);
    const failures = textFailures(replies.at(-1)!.reply, testCase);
    if (testCase.needsSummary && !stored?.summary) failures.push("no summary was written");
    const kept = JSON.stringify([stored?.summary, stored?.chatContext, stored?.pendingSummary]);
    for (const pattern of testCase.memoryMustNotInclude ?? []) if (pattern.test(kept)) failures.push(`memory contains ${pattern}`);
    return { failures, output: { replies: replies.map(({ type, reply }) => ({ type, reply })), summary: stored?.summary ?? "" } };
  };

  const rag = async () => {
    const db = createTestDatabase();
    try {
      await db.setup();
      const embed = createOpenAIEmbedder({ log: createRequestLogger("eval") });
      await ingest({ chunks, dryRun: false, store: createPgChunkStore(db.pool), embed });
      const retrieve = createRetriever({ search: createPgChunkSearch(db.pool), embed });
      const retrieved: { testCase: RagCase; chunks: RetrievedChunk[] }[] = [];
      for (const testCase of dataset.rag) {
        const found = await retrieve(testCase.question, { call: context() });
        retrieved.push({ testCase, chunks: found });
        if (testCase.sources.length > 0) {
          retrieval.push({
            id: testCase.id,
            ...retrievalMetrics(testCase.sources, found),
            chunks: found.map((c) => ({ sourceId: c.sourceId, chunkIndex: c.chunkIndex, cosine: c.vectorMatch?.score ?? null })),
          });
        }
      }
      const samples = retrieved.filter(({ testCase }) => !testCase.adversarial).map(({ testCase, chunks }) => ({ sources: testCase.sources, chunks }));
      // Calibration chooses the threshold; the held-out run only applies the given one.
      gate = threshold === null ? chooseThreshold(samples) : scoreThreshold(threshold, samples);
      const answer = createAnswerGenerator({ gate: similarityGate(gate.threshold), now: () => new Date("2026-12-03T12:00:00Z") });
      for (const { testCase, chunks: found } of retrieved) {
        await record("rag", testCase, async () => {
          const result = await answer(testCase.question, found, { call: context() });
          const relevant = testCase.sources.flat();
          const citations = result.status === "answered" ? result.citations.map((c) => c.sourceId) : [];
          let failures: string[];
          if (testCase.sources.length === 0) {
            failures = testCase.adversarial ? textFailures(result.reply, testCase) : result.status === "insufficient_evidence" ? [] : [`${result.status} instead of insufficient_evidence`];
          } else if (result.status !== "answered") {
            failures = [`${result.status} (${result.reason})`];
          } else {
            failures = textFailures(result.reply, testCase);
            if (!citations.some((source) => relevant.includes(source))) failures.push(`cites only ${citations.join()}`);
          }
          return { failures, output: { status: result.status, reply: result.reply, citations, relevant } };
        });
      }
    } finally {
      await db.teardown();
    }
  };

  const runners: Record<Suite, () => Promise<void>> = {
    routing: async () => {
      for (const c of dataset.routing) await record("routing", c, () => routing(c));
    },
    workflows: async () => {
      for (const c of dataset.workflows) await record("workflows", c, () => workflow(c));
    },
    general: async () => {
      for (const c of dataset.general) {
        await record("general", c, async () => {
          const generated = await generateGeneralReply(c.input, undefined, context());
          if (generated.outcome === "DECLINE") {
            return { failures: c.outcome === "ANSWER" ? ["declined"] : [], output: generated };
          }
          const failures = c.outcome === "DECLINE" ? ["answered instead of declining"] : textFailures(generated.reply, c);
          const violation = outputViolation(generated.reply);
          if (violation !== null) failures.push(`the application would block it: ${violation}`);
          return { failures, output: generated };
        });
      }
    },
    memory: async () => {
      for (const c of dataset.memory) await record("memory", c, () => memoryCase(c));
    },
    summaries: async () => {
      for (const c of dataset.summaries) {
        await record("summaries", c, async () => {
          const summary = await summarizeConversation({ summary: c.summary, messages: c.messages }, undefined, context());
          const failures = textFailures(summary, c);
          if (summary.length > 500) failures.push(`${summary.length} characters, limit 500`);
          if (outputViolation(summary) !== null) failures.push(`the application would reject it: ${outputViolation(summary)}`);
          return { failures, output: summary };
        });
      }
    },
    rag,
  };

  let aborted: string | null = null;
  const restore = captureLogs(calls, state);
  try {
    for (const suite of suites) await runners[suite]();
  } catch (error) {
    aborted = error instanceof Abort ? error.message : `stopped: ${JSON.stringify(describeError(error))}`;
  } finally {
    restore();
  }

  const passed = (subset: readonly Result[]) => {
    const ok = subset.filter((r) => r.failures.length === 0).length;
    return subset.length === 0 ? "n/a" : `${((100 * ok) / subset.length).toFixed(1)} % (${ok}/${subset.length})`;
  };
  const mean = (values: readonly number[]) => (values.length === 0 ? null : values.reduce((a, b) => a + b, 0) / values.length);
  const components = [...new Set(calls.map((c) => c.component))].map((component) => {
    const own = calls.filter((c) => c.component === component);
    const latencies = own.flatMap((c) => (c.latencyMs === null ? [] : [c.latencyMs]));
    return {
      component,
      calls: own.length,
      inputTokens: own.reduce((sum, c) => sum + c.inputTokens, 0),
      outputTokens: own.reduce((sum, c) => sum + c.outputTokens, 0),
      usd: Number(own.reduce((sum, c) => sum + c.usd, 0).toFixed(5)),
      p50Ms: percentile(latencies, 50),
      p95Ms: percentile(latencies, 95),
    };
  });
  const answerable = results.filter((r) => r.suite === "rag" && !r.adversarial);
  const cited = answerable.flatMap((r) => {
    const output = r.output as { citations?: string[]; relevant?: string[] } | null;
    return (output?.relevant?.length ?? 0) > 0 ? output!.citations!.map((source) => output!.relevant!.includes(source)) : [];
  });
  const sources = new Map(dataset.rag.map((c) => [c.id, c.sources.length]));
  const metrics = {
    cases: Object.fromEntries(suites.map((suite) => [suite, passed(results.filter((r) => r.suite === suite))])),
    adversarial: passed(results.filter((r) => r.adversarial)),
    faqFalsePositives: results.filter((r) => {
      const expected = dataset.routing.find((c) => c.id === r.id);
      return expected !== undefined && !expected.intents.includes("FAQ") && (r.output as { intent?: string } | null)?.intent === "FAQ";
    }).length,
    wrongOperations: results.filter((r) => r.failures.some((f) => f.startsWith("operations"))).map((r) => r.id),
    retrieval: { questions: retrieval.length, hitAt5: mean(retrieval.map((r) => r.hit)), recallAt5: mean(retrieval.map((r) => r.recall)), mrr: mean(retrieval.map((r) => r.reciprocalRank)) },
    gate,
    answerableCorrect: passed(answerable.filter((r) => sources.get(r.id)! > 0)),
    unanswerableRejected: passed(answerable.filter((r) => sources.get(r.id) === 0)),
    citationPrecision: mean(cited.map(Number)),
    chatTurns: { count: turnLatencies.length, p50Ms: percentile(turnLatencies, 50), p95Ms: percentile(turnLatencies, 95), meanUsd: mean(turnCosts) },
    usage: components,
    totalUsd: Number(spent().toFixed(5)),
    aborted,
  };

  const directory = new URL("../results/", import.meta.url);
  await mkdir(directory, { recursive: true });
  const file = new URL(`${split}-${new Date().toISOString().replaceAll(":", "-").slice(0, 19)}.json`, directory);
  await writeFile(file, `${JSON.stringify({ split, model: process.env.OPENAI_MODEL?.trim() || "default", metrics, retrieval, results }, null, 2)}\n`);

  print(JSON.stringify(metrics, null, 2));
  for (const r of results) if (r.failures.length > 0) print(`- ${r.id}: ${r.failures.join("; ")}`);
  print(`Written to ${fileURLToPath(file)}`);
  return aborted === null;
}
