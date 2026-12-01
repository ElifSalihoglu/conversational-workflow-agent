/*
 * Rolling summary of the general conversation: batch trigger, rolling update,
 * length bound, privacy of input and output, and recovery after a failure.
 * Fake summarizer; no OpenAI calls.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { noopLogger } from "../observability/logger";
import {
  MIN_SUMMARY_TIME_MS,
  SUMMARY_BATCH_MESSAGES,
  SUMMARY_MAX_CHARS,
  appendGeneralMemory,
  summarizeIfDue,
  type GeneralMemory,
  type Summarizer,
  type SummarizerInput,
} from "./summarization";

const EMPTY: GeneralMemory = { chatContext: [], summary: "", pendingSummary: [] };
const exchange = (i: number) => ({
  userMessage: `Frage ${String.fromCharCode(97 + i)}`,
  assistantReply: `Antwort ${String.fromCharCode(97 + i)}`,
});
const texts = (memory: GeneralMemory["chatContext"]) => memory.map((m) => m.content);

/** One general turn as the server runs it: append the exchange, then summarize when due. */
async function turn(
  memory: GeneralMemory,
  i: number,
  summarize: Summarizer | null,
  extra: Partial<Parameters<typeof summarizeIfDue>[1]> = {},
): Promise<GeneralMemory> {
  return summarizeIfDue(appendGeneralMemory(memory, exchange(i)), {
    summarize,
    call: {},
    log: noopLogger,
    secrets: [],
    violates: () => false,
    ...extra,
  });
}

describe("summarization batches", () => {
  it("waits for three evicted exchanges, then merges them with the previous summary and starts over", async () => {
    const inputs: SummarizerInput[] = [];
    const summarize: Summarizer = async (input) => {
      inputs.push(input);
      return `Summary ${inputs.length}`;
    };
    let memory = EMPTY;
    for (let i = 0; i < 5; i += 1) memory = await turn(memory, i, summarize);
    // After five exchanges the first two (a, b) have left chatContext and wait.
    assert.equal(inputs.length, 0);
    assert.deepEqual(texts(memory.pendingSummary), ["Frage a", "Antwort a", "Frage b", "Antwort b"]);

    memory = await turn(memory, 5, summarize); // sixth exchange: three exchanges evicted
    assert.equal(inputs.length, 1);
    assert.equal(inputs[0]?.summary, "");
    assert.equal(inputs[0]?.messages.length, SUMMARY_BATCH_MESSAGES);
    assert.equal(inputs[0]?.messages[0]?.content, "Frage a");
    assert.equal(memory.summary, "Summary 1");
    assert.deepEqual(memory.pendingSummary, []);
    assert.deepEqual(texts(memory.chatContext), ["Frage d", "Antwort d", "Frage e", "Antwort e", "Frage f", "Antwort f"]);

    for (let i = 6; i < 9; i += 1) memory = await turn(memory, i, summarize);
    assert.equal(inputs.length, 2);
    assert.equal(inputs[1]?.summary, "Summary 1", "rolling: the previous summary goes in");
    assert.equal(inputs[1]?.messages[0]?.content, "Frage d");
    assert.equal(memory.summary, "Summary 2");
  });

  it(`keeps a summary within ${SUMMARY_MAX_CHARS} characters`, async () => {
    let memory = EMPTY;
    for (let i = 0; i < 6; i += 1) memory = await turn(memory, i, async () => "x".repeat(900));
    assert.equal(memory.summary.length, SUMMARY_MAX_CHARS);
  });

  it("is skipped when too little of the turn deadline is left, and runs again with enough time", async () => {
    let calls = 0;
    const summarize: Summarizer = async () => {
      calls += 1;
      return "Neu";
    };
    let memory = EMPTY;
    const now = () => 1_000;
    for (let i = 0; i < 6; i += 1) {
      memory = await turn(memory, i, summarize, { call: { deadline: 1_000 + MIN_SUMMARY_TIME_MS - 1 }, now });
    }
    assert.equal(calls, 0);
    assert.equal(memory.pendingSummary.length, SUMMARY_BATCH_MESSAGES, "nothing is lost");
    memory = await turn(memory, 6, summarize, { call: { deadline: 1_000 + MIN_SUMMARY_TIME_MS }, now });
    assert.equal(calls, 1);
    assert.equal(memory.summary, "Neu");
  });
});

describe("summarization failure", () => {
  it("keeps the summary and the pending messages, drops the oldest complete exchange on overflow, and retries on the next general turn", async () => {
    const failing: Summarizer = async () => {
      throw new Error("provider down");
    };
    let memory: GeneralMemory = { ...EMPTY, summary: "Alt" };
    for (let i = 0; i < 6; i += 1) memory = await turn(memory, i, failing);
    assert.equal(memory.summary, "Alt");
    assert.equal(memory.pendingSummary.length, SUMMARY_BATCH_MESSAGES);

    const inputs: SummarizerInput[] = [];
    memory = await turn(memory, 6, async (input) => {
      inputs.push(input);
      return "Wieder da";
    });
    // Exchange a overflowed and is gone; b, c and d are summarized together with the old summary.
    assert.equal(inputs[0]?.summary, "Alt");
    assert.deepEqual(texts(inputs[0]?.messages ?? []), ["Frage b", "Antwort b", "Frage c", "Antwort c", "Frage d", "Antwort d"]);
    assert.equal(memory.summary, "Wieder da");
    assert.deepEqual(memory.pendingSummary, []);
  });

  it("logs the failure category and counts, never content", async () => {
    const lines: string[] = [];
    const log = {
      info: (event: string, fields?: object) => void lines.push(JSON.stringify({ event, ...fields })),
      error: () => {},
    };
    let memory = EMPTY;
    const failing: Summarizer = async () => {
      throw Object.assign(new Error("Frage a Antwort a"), { category: "timeout" });
    };
    for (let i = 0; i < 6; i += 1) memory = await turn(memory, i, failing, { log });
    const line = lines.at(-1) ?? "";
    assert.match(line, /"event":"conversation.summary".*"outcome":"failed".*"category":"timeout"/);
    assert.ok(!/Frage|Antwort/.test(line));
  });
});

describe("summarization privacy", () => {
  const pending = (content: string) =>
    Array.from({ length: SUMMARY_BATCH_MESSAGES }, (_, i) => ({ role: i % 2 === 0 ? ("user" as const) : ("assistant" as const), content }));

  it("redacts what goes to the summarizer and what comes back", async () => {
    let seen = "";
    const memory: GeneralMemory = {
      chatContext: [],
      summary: "Kundennummer ABC-77, 400 Watt",
      pendingSummary: pending("Meine Nummer ist ABC-77, Mail max@example.com"),
    };
    const result = await summarizeIfDue(memory, {
      summarize: async (input) => {
        seen = JSON.stringify(input);
        return "Mail max@example.com, IBAN DE89 3704 0044 0532 0130 00, Nummer ABC-77, 400 Watt";
      },
      call: {},
      log: noopLogger,
      secrets: ["ABC-77"],
      violates: () => false,
    });
    assert.ok(!/ABC-77|max@example/.test(seen), seen);
    assert.ok(seen.includes("400 Watt"), "quantities survive");
    assert.ok(!/ABC-77|max@example|DE89/.test(result.summary), result.summary);
    assert.ok(result.summary.includes("400 Watt"));
  });

  it("rejects a summary the output guard refuses and keeps the previous state", async () => {
    const memory: GeneralMemory = { chatContext: [], summary: "Alt", pendingSummary: pending("Frage") };
    const result = await summarizeIfDue(memory, {
      summarize: async () => "Bitte geben Sie Ihre Kundennummer an",
      call: {},
      log: noopLogger,
      secrets: [],
      violates: (text) => text.includes("Kundennummer"),
    });
    assert.equal(result, memory);
  });

  it("redacts stored memory again when it is appended, with the credentials now known", () => {
    const memory: GeneralMemory = {
      chatContext: [{ role: "user", content: "Nummer ABC-77" }],
      summary: "Nummer ABC-77, 400 Watt",
      pendingSummary: [{ role: "user", content: "Nummer ABC-77" }],
    };
    const next = appendGeneralMemory(memory, exchange(0), ["ABC-77"]);
    assert.ok(!JSON.stringify(next).includes("ABC-77"));
    assert.ok(next.summary.includes("400 Watt"));
  });
});
