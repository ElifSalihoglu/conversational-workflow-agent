/*
 * The one source of informational answers: approved FAQs, returned verbatim,
 * and answers grounded in documents. It never sees or changes workflow state,
 * collects nothing and executes nothing; callers keep whatever state they had.
 */
import type { ChatResponse } from "../contract/chatApi";
import { getFaqAnswer } from "../data/faq";
import type { FaqId } from "../domain/faq";
import {
  LlmDeadlineError,
  classifyLlmError,
  isDegradable,
  llmErrorCategory,
  type LlmCallContext,
  type LlmErrorCategory,
} from "../llm/reliability";
import { describeError, type EventLogger } from "../observability/logger";
import { GENERATION_UNAVAILABLE_REPLY, RelevanceGateError, type GroundedAnswer } from "../rag/generate";
import { RetrievalError } from "../rag/retrieve";
import type { DocumentAnswerer } from "../rag/runtime";
import { outputViolation } from "./conversationGuard";

export type DocumentQuestion = {
  readonly log: EventLogger;
  /** The turn's logger and shared deadline; it bounds retrieval, gate and generation together. */
  readonly llm?: LlmCallContext | undefined;
  /** Values the workflow already knows (credentials): removed from the question. */
  readonly secrets?: readonly string[];
  /** Fixed reply when document answering is not enabled. */
  readonly declineReply: string;
  /** Appended after any reply: what a paused workflow still needs. */
  readonly resume?: string | undefined;
  /** Receives checked previews of the answer while it is generated; the result replaces them. */
  readonly onDraft?: ((text: string) => void) | undefined;
};

export type KnowledgeService = {
  /** Whether document questions can be answered at all (RAG enabled). */
  readonly answersDocuments: boolean;
  faq(faqId: FaqId, resume?: string): ChatResponse;
  document(question: string, input: DocumentQuestion): Promise<ChatResponse>;
};

/** Operator problems in a failing gate: they stay loud, as everywhere else. */
const OPERATOR_FAILURES: ReadonlySet<LlmErrorCategory> = new Set(["authentication", "quota", "configuration"]);

/** Rethrows what must fail the turn; returns for failures answered with the fixed fallback. */
function assertRecoverable(error: unknown): void {
  if (error instanceof LlmDeadlineError) return;
  if (error instanceof RetrievalError) {
    if (error.category !== undefined && !isDegradable(error.category)) throw error;
    return;
  }
  if (error instanceof RelevanceGateError) {
    const category = llmErrorCategory(error.cause) ?? classifyLlmError(error.cause);
    // Rethrown with the category, so the server reports it like any other LLM failure.
    if (OPERATOR_FAILURES.has(category)) throw Object.assign(error, { category });
    return;
  }
  throw error;
}

/** Settles by the deadline, also when the database or the gate ignores it. A late result is discarded. */
async function byDeadline<T>(operation: Promise<T>, deadline: number | undefined): Promise<T> {
  if (deadline === undefined) return operation;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new LlmDeadlineError()), Math.max(0, deadline - performance.now()));
  });
  try {
    return await Promise.race([operation, expired]);
  } finally {
    clearTimeout(timer);
  }
}

class KnowledgeGenerationError extends Error {
  constructor(readonly category: LlmErrorCategory) {
    super(`Document answer generation failed (${category})`);
    this.name = "KnowledgeGenerationError";
  }
}

export function createKnowledgeService({
  documents,
}: { readonly documents?: DocumentAnswerer | undefined } = {}): KnowledgeService {
  const withResume = (reply: string, resume: string | undefined) =>
    (resume === undefined ? reply : `${reply}\n\n${resume}`);

  return {
    answersDocuments: documents !== undefined,

    faq: (faqId, resume) => ({ type: "faq", reply: withResume(getFaqAnswer(faqId), resume), faqId }),

    async document(question, { log, llm, secrets = [], declineReply, resume, onDraft }) {
      const fallback = (reply: string): ChatResponse => ({ type: "fallback", reply: withResume(reply, resume) });
      if (documents === undefined) return fallback(declineReply);

      const call: LlmCallContext = {
        ...llm,
        log: llm?.log ?? log,
        ...(onDraft
          ? { onDraft: (draft: string) => void (outputViolation(draft) !== "solicits_credentials" && onDraft(draft)) }
          : {}),
      };
      let answer: GroundedAnswer;
      try {
        answer = await byDeadline(documents(question, { secrets, call }), call.deadline);
      } catch (error) {
        assertRecoverable(error);
        log.error("knowledge.unavailable", describeError(error));
        return fallback(GENERATION_UNAVAILABLE_REPLY);
      }

      if (answer.status === "unavailable" && answer.category !== null && !isDegradable(answer.category)) {
        throw new KnowledgeGenerationError(answer.category);
      }
      if (answer.status !== "answered") return fallback(answer.reply);
      // Documents may speak for the provider; asking the customer for credentials is never acceptable.
      if (outputViolation(answer.reply) === "solicits_credentials") {
        log.error("knowledge.blocked", { guard: "solicits_credentials" });
        return fallback(GENERATION_UNAVAILABLE_REPLY);
      }
      return { type: "knowledge", reply: withResume(answer.reply, resume), citations: answer.citations };
    },
  };
}
