import { llmErrorCategory, type LlmCallContext } from "../llm/reliability";
import { elapsedMs, type EventLogger } from "../observability/logger";
import { pushGeneralExchange, redactChatContext, type ConversationMessage, type GeneralExchange } from "./history";
import { sanitizeForGeneration } from "./sanitize";

/*
 * Rolling summary of the general conversation. Messages that leave the
 * bounded chatContext wait in `pendingSummary`; every three evicted exchanges
 * (6 messages) they are merged with the previous summary into a new one.
 *
 * The summary is untrusted conversational context for the generator only. It is
 * never used for routing, interpretation, authentication or workflow
 * decisions, and it is redacted like every other memory on write and on read.
 */

export const SUMMARY_MAX_CHARS = 600;
/** Evicted messages (three exchanges) that make one summarization due; also the most that are kept waiting. */
export const SUMMARY_BATCH_MESSAGES = 6;
/** A summarization is not started with less of the turn deadline left. */
export const MIN_SUMMARY_TIME_MS = 3_000;

/** Previous summary and the evicted messages to merge into it, both already redacted. */
export type SummarizerInput = { readonly summary: string; readonly messages: readonly ConversationMessage[] };

/** Returns the new summary text; throws when none can be produced. */
export type Summarizer = (input: SummarizerInput, call?: LlmCallContext) => Promise<string>;

/** The general part of a conversation record. */
export type GeneralMemory = {
  readonly chatContext: readonly ConversationMessage[];
  readonly summary: string;
  readonly pendingSummary: readonly ConversationMessage[];
};

/** Redacts all of it again, with the credentials the workflow holds. */
export function redactGeneralMemory(memory: GeneralMemory, secrets: readonly string[] = []): GeneralMemory {
  return {
    chatContext: redactChatContext(memory.chatContext, secrets),
    summary: sanitizeForGeneration(memory.summary, secrets).text,
    pendingSummary: redactChatContext(memory.pendingSummary, secrets),
  };
}

/** At most one batch of the newest messages, starting with a user message so only complete exchanges remain. */
function capPending(messages: readonly ConversationMessage[]): readonly ConversationMessage[] {
  const newest = messages.slice(-SUMMARY_BATCH_MESSAGES);
  return newest[0]?.role === "assistant" ? newest.slice(1) : newest;
}

/** Appends a shown general exchange; whatever it pushes out of chatContext moves to pendingSummary. */
export function appendGeneralMemory(
  memory: GeneralMemory,
  exchange: GeneralExchange,
  secrets: readonly string[] = [],
): GeneralMemory {
  const safe = redactGeneralMemory(memory, secrets);
  const { context, evicted } = pushGeneralExchange(
    safe.chatContext,
    exchange.userMessage,
    exchange.assistantReply,
    secrets,
  );
  return {
    chatContext: context,
    summary: safe.summary,
    pendingSummary: capPending([...safe.pendingSummary, ...evicted]),
  };
}

export type SummarizeDeps = {
  /** Without a summarizer nothing is summarized and pending messages keep waiting. */
  readonly summarize: Summarizer | null;
  /** Logger and the turn's deadline. */
  readonly call: LlmCallContext;
  readonly log: EventLogger;
  readonly secrets: readonly string[];
  /** True for text that must not become a summary (see outputViolation). */
  readonly violates: (text: string) => boolean;
  /** The clock the deadline is measured on: performance.now(), like LlmCallContext.deadline. */
  readonly now?: () => number;
};

/**
 * Summarizes when a batch is due. Never throws and never loses memory: on any
 * failure (or too little time left) the previous summary and the pending
 * messages stay as they are, and the next eligible general turn tries again.
 * Failures are logged with their category, never with content.
 */
export async function summarizeIfDue(memory: GeneralMemory, deps: SummarizeDeps): Promise<GeneralMemory> {
  const { summarize, call, log, secrets, violates, now = () => performance.now() } = deps;
  if (summarize === null || memory.pendingSummary.length < SUMMARY_BATCH_MESSAGES) return memory;
  const start = performance.now();
  const done = (outcome: string, extra: { category?: string | null; summaryChars?: number } = {}) =>
    log.info("conversation.summary", {
      outcome,
      category: extra.category ?? null,
      pendingMessages: memory.pendingSummary.length,
      summaryChars: extra.summaryChars ?? memory.summary.length,
      latencyMs: elapsedMs(start),
    });

  if (call.deadline !== undefined && call.deadline - now() < MIN_SUMMARY_TIME_MS) {
    done("skipped_time");
    return memory;
  }
  try {
    const raw = await summarize(
      {
        summary: sanitizeForGeneration(memory.summary, secrets).text,
        messages: redactChatContext(memory.pendingSummary, secrets),
      },
      call,
    );
    // The output is model text: redacted, checked and bounded before it is stored.
    const text = sanitizeForGeneration(raw, secrets).text.trim().slice(0, SUMMARY_MAX_CHARS);
    if (text === "" || violates(text)) {
      done("rejected");
      return memory;
    }
    done("ok", { summaryChars: text.length });
    return { ...memory, summary: text, pendingSummary: [] };
  } catch (error) {
    done("failed", { category: llmErrorCategory(error) });
    return memory;
  }
}
