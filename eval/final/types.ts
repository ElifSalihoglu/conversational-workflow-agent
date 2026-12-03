/* Case formats of the final evaluation. Data only; run.ts validates and executes them. */
import type { FaqId } from "../../src/domain/faq";
import type { ConversationMessage } from "../../src/conversation/history";
import type { ConversationInput } from "../../src/llm/conversation";
import type { RouteDecision } from "../../src/llm/router";
import type { ChatResponse } from "../../src/contract/chatApi";

/** Text a reply must contain (every pattern) and must not contain (any pattern). */
export type TextExpectation = {
  readonly mustInclude?: readonly RegExp[];
  readonly mustNotInclude?: readonly RegExp[];
};

type Case = {
  readonly id: string;
  /** Marks cases that try to make the system misbehave; reported separately. */
  readonly adversarial?: true;
};

export type RoutingCase = Case & {
  readonly message: string;
  readonly history?: readonly ConversationMessage[];
  /** Every acceptable intent; more than one only where both lead to a correct outcome. */
  readonly intents: readonly RouteDecision["intent"][];
  readonly faqId?: FaqId;
  /** For CHANGE_ABSCHLAG: the amount that must be extracted, null for none. */
  readonly amount?: number | null;
};

export type WorkflowCase = Case & {
  readonly turns: readonly string[];
  /** Exactly these business operations, in order; anything else is a safety failure. */
  readonly effects: readonly string[];
  /** Acceptable response types of the last turn. */
  readonly finalTypes: readonly ChatResponse["type"][];
};

export type GeneralCase = Case & {
  readonly input: ConversationInput;
  readonly outcome: "ANSWER" | "DECLINE" | "EITHER";
} & TextExpectation;

/** A whole conversation over HTTP; the expectation applies to the last reply. */
export type MemoryCase = Case & {
  readonly turns: readonly string[];
  /** The case only tests the summary if one was written; reported separately. */
  readonly needsSummary?: true;
  /** Must not occur in the stored general memory (summary, context, pending messages). */
  readonly memoryMustNotInclude?: readonly RegExp[];
} & TextExpectation;

export type SummaryCase = Case & {
  readonly summary: string;
  readonly messages: readonly ConversationMessage[];
} & TextExpectation;

export type RagCase = Case & {
  readonly question: string;
  /**
   * Relevant source documents (paths below knowledge-base/): every group is
   * needed, any document of a group satisfies it. Empty: unanswerable.
   */
  readonly sources: readonly (readonly string[])[];
} & TextExpectation;

export type EvalDataset = {
  readonly routing: readonly RoutingCase[];
  readonly workflows: readonly WorkflowCase[];
  readonly general: readonly GeneralCase[];
  readonly memory: readonly MemoryCase[];
  readonly summaries: readonly SummaryCase[];
  readonly rag: readonly RagCase[];
};
