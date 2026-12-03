import type { ChatResponse } from "../contract/chatApi";
import { redactChatContext, type ConversationMessage, type GeneralExchange } from "../conversation/history";
import { sanitizeForGeneration } from "../conversation/sanitize";
import type { ConversationGenerator } from "../llm/conversation";
import { isDegradable, llmErrorCategory, type LlmCallContext } from "../llm/reliability";
import { completeSentences } from "../llm/streaming";
import { elapsedMs, type EventLogger } from "../observability/logger";
import { isAccountSpecific, outputViolation } from "./conversationGuard";

/*
 * One general-conversation turn: sanitize → (optional) generate → check the
 * output → reply. It never touches workflow state; callers keep whatever
 * state they had. Every way this can fail ends in a fixed text.
 */

export type GeneralTurnInput = {
  readonly converse: ConversationGenerator | undefined;
  readonly chatContext: readonly ConversationMessage[];
  /** Untrusted recap of older general turns; redacted again before it is sent. */
  readonly summary?: string | undefined;
  readonly log: EventLogger;
  readonly llm?: LlmCallContext | undefined;
  /** Fixed reply when nothing can be answered (declined, blocked, not configured). */
  readonly declineReply: string;
  /** Fixed reply when the model is unavailable for this message. */
  readonly unavailableReply: string;
  /** Values the workflow already knows (credentials): removed from everything sent to the generator. */
  readonly secrets?: readonly string[] | undefined;
  /** Appended after any reply: what a paused workflow still needs. */
  readonly resume?: string | undefined;
  /** Receives checked previews of the answer while it is generated; the result replaces them. */
  readonly onDraft?: ((text: string) => void) | undefined;
};

export type GeneralTurnResult = {
  readonly response: ChatResponse;
  /** Set only when a generated answer was shown; the caller appends it to the stored context. */
  readonly generalExchange?: GeneralExchange;
};

export async function answerGeneral(message: string, input: GeneralTurnInput): Promise<GeneralTurnResult> {
  const { converse, chatContext, summary = "", log, llm, declineReply, unavailableReply, resume, secrets = [], onDraft } = input;
  const suffix = resume === undefined ? "" : `\n\n${resume}`;
  const start = performance.now();
  const sanitized = sanitizeForGeneration(message, secrets);
  const done = (outcome: string, guard: string | null = null) =>
    log.info("conversation.general", {
      outcome,
      guard,
      redactions: sanitized.redactions,
      contextMessages: chatContext.length,
      latencyMs: elapsedMs(start),
    });
  const fallback = (reply: string): GeneralTurnResult => ({
    response: { type: "fallback", reply: `${reply}${suffix}` },
  });

  if (converse === undefined) {
    done("not_configured");
    return fallback(declineReply);
  }
  // Provider- or account-specific wording: never answered from general knowledge.
  if (isAccountSpecific(message)) {
    done("blocked", "account_specific");
    return fallback(declineReply);
  }

  // Only finished sentences that pass the output guard are previewed.
  const call: LlmCallContext | undefined = onDraft
    ? {
        ...llm,
        onDraft: (raw) => {
          const draft = completeSentences(raw).trim();
          if (draft !== "" && outputViolation(draft) === null) onDraft(draft);
        },
      }
    : llm;

  let generated;
  try {
    generated = await converse(
      {
        message: sanitized.text,
        context: redactChatContext(chatContext, secrets),
        ...(summary === "" ? {} : { summary: sanitizeForGeneration(summary, secrets).text }),
      },
      call,
    );
  } catch (error) {
    const category = llmErrorCategory(error);
    // Nothing is at stake in a general answer, so transient or message-specific failures degrade;
    // operator problems (credentials, quota, configuration) and unknown errors stay loud.
    if (category === null || !isDegradable(category)) throw error;
    log.info("conversation.general", {
      outcome: "unavailable",
      guard: null,
      category,
      redactions: sanitized.redactions,
      contextMessages: chatContext.length,
      latencyMs: elapsedMs(start),
    });
    return fallback(unavailableReply);
  }

  if (generated.outcome === "DECLINE") {
    done("declined");
    return fallback(declineReply);
  }
  const violation = outputViolation(generated.reply);
  if (violation !== null) {
    done("blocked", violation);
    return fallback(declineReply);
  }
  done("answered");
  return {
    response: { type: "general", reply: `${generated.reply}${suffix}` },
    generalExchange: { userMessage: message, assistantReply: generated.reply },
  };
}
