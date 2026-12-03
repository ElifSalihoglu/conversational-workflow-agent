import type { FaqId } from "../domain/faq";

/*
 * The HTTP contract of POST /api/chat, shared by the backend (which builds
 * the responses) and the frontend (which parses them).
 *
 * Types only: no runtime code, no dependency on the application layer. The
 * single source of truth for the literal unions below; the workflow state and
 * the small-talk module derive from them. FaqId comes from the domain
 * catalog, which is a pure definition.
 */

/** The value a workflow asks the customer for next. */
export type WorkflowSlot = "amount" | "kundennummer" | "plz" | "topic" | "window";

export type SmallTalkCategory = "GREETING" | "THANKS" | "FAREWELL";

/**
 * Verification status reported to the client. Sent only on turns that change
 * it; omitted otherwise. A verified status contains only the minimum needed
 * for display: never the PLZ or other customer fields.
 */
export type AccountStatus =
  | { readonly verified: false }
  | { readonly verified: true; readonly kundennummer: string; readonly abschlag: number };

/** A document passage an answer cites. Built by the server from the stored chunk, never from model output. */
export type Citation = {
  /** Id under which the passage was given to the model, valid for this answer only. */
  readonly id: string;
  readonly sourceId: string;
  readonly sourceType: "markdown" | "json" | "pdf";
  readonly chunkIndex: number;
  readonly section?: string;
  readonly entryId?: string;
  readonly page?: number;
};

/**
 * Business-level chat result returned to the client. Each `type` carries
 * only the fields that make sense for it. Never contains customer data,
 * credentials, prompts or model output.
 */
export type ChatResponse =
  | { readonly type: "faq"; readonly reply: string; readonly faqId: FaqId }
  | { readonly type: "fallback"; readonly reply: string }
  /** Generated from retrieved documents only; always has at least one citation. */
  | { readonly type: "knowledge"; readonly reply: string; readonly citations: readonly Citation[] }
  | { readonly type: "small_talk"; readonly reply: string; readonly category: SmallTalkCategory }
  /** Generated reply to casual conversation or a general knowledge question. Never provider or account facts. */
  | { readonly type: "general"; readonly reply: string }
  /** The message is ambiguous (unclear, or general question mixed with transactional content); nothing was done. */
  | { readonly type: "clarification"; readonly reply: string }
  | { readonly type: "workflow_prompt"; readonly reply: string; readonly awaiting: WorkflowSlot }
  /** All information is complete, but the customer asked to wait before executing. */
  | { readonly type: "workflow_on_hold"; readonly reply: string }
  | {
      readonly type: "authentication_failed";
      readonly reply: string;
      /** false when the workflow was ended after too many failed attempts. */
      readonly canRetry: boolean;
    }
  | { readonly type: "abschlag_changed"; readonly reply: string; readonly newAmount: number }
  | { readonly type: "employee_callback"; readonly reply: string }
  | { readonly type: "no_change"; readonly reply: string }
  /** A callback was registered for the verified customer. */
  | { readonly type: "callback_scheduled"; readonly reply: string }
  | { readonly type: "workflow_cancelled"; readonly reply: string };

/** Error codes a client can act on; other errors carry only a message. */
export type ChatErrorCode =
  /** Another turn of this conversation is still running (HTTP 409); nothing was read, changed or executed. */
  | "conversation_busy"
  /** HTTP 429: too many requests from this client; see Retry-After. */
  | "rate_limited"
  /** HTTP 429: too many turns are running; see Retry-After. */
  | "server_busy"
  /** HTTP 429: too many failed authentications from this client; nothing was saved or executed. */
  | "auth_throttled";

export type ChatApiErrorBody = { readonly error: string; readonly code?: ChatErrorCode };

/**
 * One line of a streamed response (`Accept: application/x-ndjson`). The server
 * streams only while it generates an answer; every other turn gets the plain
 * JSON body or error, as without the header.
 */
export type ChatStreamEvent =
  /** The checked answer so far; replaces any earlier draft. Not the result. */
  | { readonly event: "draft"; readonly text: string }
  /** The result of the turn; replaces the draft. */
  | { readonly event: "final"; readonly response: ChatApiResponse }
  /** The turn failed after streaming had begun; the draft is void. */
  | ({ readonly event: "error" } & ChatApiErrorBody);

/**
 * Body of a successful response: the server-issued conversation id and the
 * business-level result, plus the verification status on turns that change it.
 */
export type ChatApiResponse = { readonly conversationId: string } & ChatResponse & {
    readonly account?: AccountStatus;
  };
