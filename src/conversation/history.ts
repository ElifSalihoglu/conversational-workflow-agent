import { sanitizeForGeneration } from "./sanitize";

/**
 * Short-term conversation memory: the last few messages of one conversation.
 *
 * It is context for understanding the next message, never a source of
 * truth. Authentication, collected values and business decisions live only
 * in the workflow state (state.ts).
 *
 * Messages are redacted when stored and when read (redactHistory): credentials,
 * e-mail addresses, IBANs and labelled passwords are removed and digits are masked,
 * so the history can never hold a Kundennummer, PLZ or amount. Values the model needs (the requested amount,
 * which slot is awaited) come from the workflow state instead.
 *
 * The general conversation model gets a different, separate buffer (see
 * appendGeneralExchange): general turns only, with context-aware redaction
 * instead of masking every digit.
 */
export type ConversationMessage = {
  readonly role: "user" | "assistant";
  readonly content: string;
};

/** Three exchanges (user + assistant) are enough to resolve a follow-up message. */
export const MAX_HISTORY_MESSAGES = 6;

const maskDigits = (text: string): string => text.replace(/\d/g, "#");

/**
 * The one redaction for everything kept as memory. `secrets` are the credential
 * values the workflow holds before and after the turn (see the server).
 * Identifiers, labelled passwords, IBANs and e-mail addresses are removed first
 * (sanitizeForGeneration); the workflow history additionally masks every remaining digit.
 */
export const redactHistory = (history: readonly ConversationMessage[], secrets: readonly string[] = []) =>
  history.map((m) => ({ ...m, content: maskDigits(sanitizeForGeneration(m.content, secrets).text) }));

/** Redaction for the generator's context: quantities, years and amounts survive. */
export const redactChatContext = (context: readonly ConversationMessage[], secrets: readonly string[] = []) =>
  context.map((m) => ({ ...m, content: sanitizeForGeneration(m.content, secrets).text }));

/** Returns the history with one exchange appended, bounded to the most recent messages. Every kept message is redacted again. */
export function appendExchange(
  history: readonly ConversationMessage[],
  userMessage: string,
  assistantReply: string,
  secrets: readonly string[] = [],
): readonly ConversationMessage[] {
  return redactHistory(
    [
      ...history,
      { role: "user" as const, content: userMessage },
      { role: "assistant" as const, content: assistantReply },
    ],
    secrets,
  ).slice(-MAX_HISTORY_MESSAGES);
}

/** The components that receive conversation memory. */
export type ContextComponent = "router" | "interpreter" | "generator";

/** How many of the most recent stored messages each component receives. Independent of each other and of the storage bounds. */
export const CONTEXT_LIMITS = {
  router: 6,
  interpreter: 6,
  generator: 6,
} as const satisfies Record<ContextComponent, number>;

/** Rough size of a text in model tokens: no tokenizer, deliberately on the high side. */
export const estimateTokens = (text: string): number => Math.ceil(text.length / 3);

/**
 * Estimated tokens of conversation memory each component may receive. These
 * bound the memory part of a request only, not the total model input.
 */
export const CONTEXT_TOKEN_BUDGETS = {
  router: 300,
  interpreter: 300,
  generator: 1200,
} as const satisfies Record<ContextComponent, number>;

/**
 * The newest messages that fit the budget, oldest dropped first and never a gap.
 * If even the newest message alone is too large, it is cut (with "…") to the budget
 * instead of being dropped, so a follow-up still has its most recent turn (`cutNewest`).
 */
function fitBudget(
  messages: readonly ConversationMessage[],
  budget: number,
  cutNewest = true,
): readonly ConversationMessage[] {
  const kept: ConversationMessage[] = [];
  if (budget <= 0) return kept;
  let used = 0;
  for (const message of [...messages].reverse()) {
    const cost = estimateTokens(message.content);
    if (used + cost > budget) {
      if (kept.length === 0 && cutNewest) kept.push({ ...message, content: `${message.content.slice(0, budget * 3 - 1)}…` });
      break;
    }
    kept.unshift(message);
    used += cost;
  }
  return kept;
}

/** What the store keeps as memory (a subset of ConversationRecord). */
export type StoredMemory = {
  readonly history: readonly ConversationMessage[];
  readonly chatContext: readonly ConversationMessage[];
  /** Rolling recap of general turns that left chatContext, and the evicted messages not yet summarized. */
  readonly summary?: string;
  readonly pendingSummary?: readonly ConversationMessage[];
};

export type SelectedContext = {
  readonly router: readonly ConversationMessage[];
  readonly interpreter: readonly ConversationMessage[];
  /** Unsummarized evicted messages, then the recent general messages: oldest first. */
  readonly generator: readonly ConversationMessage[];
  /** Untrusted recap of older general turns. Only the generator ever receives it. */
  readonly summary: string;
};

/**
 * The one place that decides what each component sees: router and interpreter
 * get the workflow history, the generator gets the general context, each
 * redacted on read (with the credentials known before the turn), cut to its message
 * limit and then to its token budget (after redaction, so the estimate matches what is sent). Pure: nothing is stored here, and the stored memory is not changed.
 *
 * The generator's budget is shared: the summary (at most 600 characters) is reserved first,
 * the rest goes to the recent messages, then to the pending (evicted, unsummarized) ones,
 * which are added only if every recent message was kept whole (no gap between the two).
 */
export function selectContext(memory: StoredMemory, secrets: readonly string[] = []): SelectedContext {
  const history = redactHistory(memory.history, secrets);
  const chatContext = redactChatContext(memory.chatContext, secrets);
  const select = (
    messages: readonly ConversationMessage[],
    component: ContextComponent,
    budget: number = CONTEXT_TOKEN_BUDGETS[component],
  ) => fitBudget(messages.slice(Math.max(0, messages.length - CONTEXT_LIMITS[component])), budget);
  const tokens = (messages: readonly ConversationMessage[]) =>
    messages.reduce((sum, m) => sum + estimateTokens(m.content), 0);
  const summaryText = sanitizeForGeneration(memory.summary ?? "", secrets).text;
  const summary = estimateTokens(summaryText) <= CONTEXT_TOKEN_BUDGETS.generator ? summaryText : "";
  const recent = select(chatContext, "generator", CONTEXT_TOKEN_BUDGETS.generator - estimateTokens(summary));
  const remaining = CONTEXT_TOKEN_BUDGETS.generator - estimateTokens(summary) - tokens(recent);
  const pending =
    recent.length === chatContext.length
      ? fitBudget(redactChatContext(memory.pendingSummary ?? [], secrets), remaining, false)
      : [];
  return {
    router: select(history, "router"),
    interpreter: select(history, "interpreter"),
    generator: [...pending, ...recent],
    summary,
  };
}

/** Counts for the log, never content: messages kept, estimated tokens, messages dropped (limit and budget together). */
export function contextStats(memory: StoredMemory, selected: SelectedContext): Record<string, number> {
  const stored = {
    router: memory.history.length,
    interpreter: memory.history.length,
    generator: memory.chatContext.length + (memory.pendingSummary?.length ?? 0),
  };
  const stats: Record<string, number> = {};
  for (const component of ["router", "interpreter", "generator"] as const) {
    const view = selected[component];
    stats[`${component}Messages`] = view.length;
    const summaryTokens = component === "generator" ? estimateTokens(selected.summary) : 0;
    stats[`${component}EstimatedTokens`] = view.reduce((sum, m) => sum + estimateTokens(m.content), summaryTokens);
    stats[`${component}Dropped`] = stored[component] - view.length;
  }
  return stats;
}

/** Same bound as the workflow history: three exchanges are enough for a follow-up. */
export const MAX_CHAT_CONTEXT_MESSAGES = 6;

/** One shown general answer with the message it answered, as the turn reports it; redacted only when stored. */
export type GeneralExchange = { readonly userMessage: string; readonly assistantReply: string };

/**
 * Appends one general-conversation exchange to the generator's context.
 * Every kept message is redacted again (redactChatContext, including the workflow's
 * known credentials), so identifiers never enter it, while quantities, years and amounts survive for follow-ups.
 * `evicted` are the oldest messages pushed out of the bounded context, oldest first.
 */
export function pushGeneralExchange(
  context: readonly ConversationMessage[],
  userMessage: string,
  assistantReply: string,
  secrets: readonly string[] = [],
): { readonly context: readonly ConversationMessage[]; readonly evicted: readonly ConversationMessage[] } {
  const all = redactChatContext(
    [
      ...context,
      { role: "user" as const, content: userMessage },
      { role: "assistant" as const, content: assistantReply },
    ],
    secrets,
  );
  const cut = Math.max(0, all.length - MAX_CHAT_CONTEXT_MESSAGES);
  return { context: all.slice(cut), evicted: all.slice(0, cut) };
}

/** The bounded context after one exchange; see pushGeneralExchange. */
export const appendGeneralExchange = (
  context: readonly ConversationMessage[],
  userMessage: string,
  assistantReply: string,
  secrets: readonly string[] = [],
): readonly ConversationMessage[] => pushGeneralExchange(context, userMessage, assistantReply, secrets).context;
