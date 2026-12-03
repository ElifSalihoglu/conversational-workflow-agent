import type { AccountStatus, ChatResponse, WorkflowSlot } from "../contract/chatApi";
import type { ConversationMessage } from "../conversation/history";
import type { ScheduleCallbackWorkflow } from "../conversation/state";
import {
  isCallbackTopic,
  isCallbackWindow,
  type CallbackTopic,
  type CallbackWindow,
} from "../domain/callback";
import type { EventLogger } from "../observability/logger";
import {
  authenticateStep,
  collectInterpretedCredentials,
  credentialSecrets,
  initialCredentials,
  mergeCredentials,
  missingCredentialSlots,
  reclassifyCredentials,
} from "../workflow/credentials";
import { executionCue } from "../workflow/cues";
import {
  IDLE,
  type CandidateValues,
  type ChatTurn,
  type InterpretationReason,
  type InterpreterContextBase,
  type WorkflowDefinition,
  type WorkflowDeps,
  type WorkflowTurn,
} from "../workflow/types";
import { CALLBACK_MESSAGES } from "./callbackMessages";
import { callbackInterpreterSpec } from "./callbackInterpreter";
import type { CallbackServices } from "./callbackService";
import { extractSlots, isQuestionShaped, type SlotExtraction } from "./slots";
import { WORKFLOW_MESSAGES } from "./workflowMessages";

/*
 * The SCHEDULE_CALLBACK workflow: a WorkflowDefinition for the generic engine.
 * It collects a topic and a preferred time window, authenticates the customer
 * with the shared credential handling, and registers exactly one callback
 * through CallbackService. Lifecycle (cancel, hold, resume, interruptions,
 * interpreter degradation) comes from the engine.
 *
 * Topic and window are enumerated, so parsing is a keyword match. The model
 * may only propose listed values, and a proposed value is used only if the
 * message itself names it.
 */

export type CallbackWorkflowDependencies = WorkflowDeps<CallbackServices>;

type CallbackSlot = Extract<WorkflowSlot, "topic" | "window" | "kundennummer" | "plz">;

type CallbackParsed = {
  /** Credential parsing only: the Kundennummer and PLZ the message labels or answers with. */
  readonly credentials: SlotExtraction;
  readonly topics: readonly CallbackTopic[];
  readonly windows: readonly CallbackWindow[];
  /** A question about a topic is not an answer to the workflow. */
  readonly question: boolean;
};

type CallbackCandidates = {
  topic?: CallbackTopic;
  window?: CallbackWindow;
  kundennummer?: string;
  plz?: string;
};

/** What the interpreter receives for this workflow, on top of the generic fields. */
export type CallbackContext = InterpreterContextBase<"SCHEDULE_CALLBACK"> & {
  readonly topic: CallbackTopic | null;
  readonly window: CallbackWindow | null;
  readonly collected: readonly ("kundennummer" | "plz")[];
  readonly authenticated: boolean;
};

// A keyword starts a word: "Abschlags", "Rechnungen", "Vormittag" all match.
const TOPIC_PATTERNS: readonly (readonly [CallbackTopic, RegExp])[] = [
  ["Abschlag", /(?<![\p{L}])abschlag/iu],
  ["Rechnung", /(?<![\p{L}])rechnung/iu],
  ["Tarif", /(?<![\p{L}])tarif/iu],
];
const WINDOW_PATTERNS: readonly (readonly [CallbackWindow, RegExp])[] = [
  ["vormittags", /(?<![\p{L}])vormittag/iu],
  ["nachmittags", /(?<![\p{L}])nachmittag/iu],
];
const CALLBACK_WORD = /(?<![\p{L}])(?:rückruf|zurückrufen|anruf|anrufen)/iu;

const mentioned = <T extends string>(patterns: readonly (readonly [T, RegExp])[], text: string): T[] =>
  patterns.filter(([, pattern]) => pattern.test(text)).map(([value]) => value);

const UNVERIFIED: AccountStatus = { verified: false };

const ASK = {
  ...CALLBACK_MESSAGES.ask,
  kundennummer: WORKFLOW_MESSAGES.ask.kundennummer,
  plz: WORKFLOW_MESSAGES.ask.plz,
} as const;

/** Missing slots in the order they are asked for: topic, window, then the credentials. */
function missingCallbackSlots(workflow: ScheduleCallbackWorkflow): CallbackSlot[] {
  const missing: CallbackSlot[] = [];
  if (workflow.topic === null) missing.push("topic");
  if (workflow.window === null) missing.push("window");
  return [...missing, ...missingCredentialSlots(workflow.credentials)];
}

const nextSlot = (workflow: ScheduleCallbackWorkflow): CallbackSlot | null => missingCallbackSlots(workflow)[0] ?? null;

/** What the workflow still needs, or the on-hold notice when everything is collected. */
function pendingResponse(
  workflow: ScheduleCallbackWorkflow,
  prefix: string,
  style: "ask" | "resume",
): Extract<ChatResponse, { type: "workflow_prompt" | "workflow_on_hold" }> {
  const slot = nextSlot(workflow);
  if (slot === null && workflow.topic !== null && workflow.window !== null) {
    return { type: "workflow_on_hold", reply: `${prefix}${CALLBACK_MESSAGES.onHold(workflow.topic, workflow.window)}` };
  }
  const awaiting = slot ?? "topic";
  const texts = style === "ask" ? ASK : CALLBACK_MESSAGES.resume;
  return { type: "workflow_prompt", reply: `${prefix}${texts[awaiting]}`, awaiting };
}

const credentialCandidates = (extraction: SlotExtraction) => ({
  kundennummer: extraction.candidates.kundennummer,
  plz: extraction.candidates.plz,
});

/** Parser values win; a value the model proposed counts only if the message itself names it. */
function collectCandidates(
  workflow: ScheduleCallbackWorkflow,
  message: string,
  parsed: CallbackParsed,
  interpreted: CandidateValues | null,
  log: EventLogger,
): CallbackCandidates {
  const { credentials, topics, windows, question } = parsed;
  const candidates: CallbackCandidates = {};
  const { kundennummer, plz } = credentialCandidates(credentials);
  if (kundennummer !== undefined) candidates.kundennummer = kundennummer;
  if (plz !== undefined) candidates.plz = plz;
  const [topic] = topics;
  const [window] = windows;
  if (!question && topics.length === 1 && topic !== undefined) candidates.topic = topic;
  if (!question && windows.length === 1 && window !== undefined) candidates.window = window;
  if (interpreted === null) return candidates;

  // The interpretation replaces the parser's guess from the awaited slot.
  if (credentials.guessedSlot === "kundennummer" || credentials.guessedSlot === "plz") {
    delete candidates[credentials.guessedSlot];
  }
  const discard = (slot: CallbackSlot, reason: string) =>
    log.info("workflow.candidate_discarded", { slot, source: "llm", reason });

  const proposedTopic = interpreted.topic;
  if (proposedTopic !== undefined && candidates.topic === undefined) {
    if (!isCallbackTopic(proposedTopic)) discard("topic", "invalid");
    else if (!mentioned(TOPIC_PATTERNS, message).includes(proposedTopic)) discard("topic", "not_in_message");
    else if (question) discard("topic", "not_about_workflow");
    else candidates.topic = proposedTopic;
  }
  const proposedWindow = interpreted.window;
  if (proposedWindow !== undefined && candidates.window === undefined) {
    if (!isCallbackWindow(proposedWindow)) discard("window", "invalid");
    else if (!mentioned(WINDOW_PATTERNS, message).includes(proposedWindow)) discard("window", "not_in_message");
    else if (question) discard("window", "not_about_workflow");
    else candidates.window = proposedWindow;
  }

  const proposed = {
    ...(typeof interpreted.kundennummer === "string" ? { kundennummer: interpreted.kundennummer } : {}),
    ...(typeof interpreted.plz === "string" ? { plz: interpreted.plz } : {}),
  };
  // One number cannot be two credentials.
  if (proposed.kundennummer !== undefined && proposed.kundennummer === proposed.plz) {
    discard("kundennummer", "conflict");
    return candidates;
  }
  Object.assign(
    candidates,
    collectInterpretedCredentials(
      {
        message,
        interpreted: proposed,
        parsed: candidates,
        missing: missingCallbackSlots(workflow),
        aboutWorkflow: topics.length > 0 || windows.length > 0 || CALLBACK_WORD.test(message),
        questionShaped: question,
      },
      log,
    ),
  );
  return candidates;
}

/** Why the parser's result is not enough on its own; null when it is. */
function reasonFor({ credentials, topics, windows, question }: CallbackParsed): InterpretationReason | null {
  if (credentials.ambiguous || topics.length > 1 || windows.length > 1) return "ambiguous";
  if (credentials.guessedSlot !== null) return "guessed_slot";
  const { kundennummer, plz } = credentialCandidates(credentials);
  const found =
    kundennummer !== undefined ||
    plz !== undefined ||
    credentials.reclassifiedAs !== null ||
    topics.length > 0 ||
    windows.length > 0;
  if (!found) return "no_values";
  return question ? "not_slot_shaped" : null;
}

async function processMessage(
  current: ScheduleCallbackWorkflow,
  turn: WorkflowTurn<CallbackParsed>,
  { log, callback, authThrottle }: CallbackWorkflowDependencies,
  isStart: boolean,
): Promise<ChatTurn> {
  const { parsed, message } = turn;
  const candidates = collectCandidates(current, message, parsed, turn.interpreted, log);
  const credentials = reclassifyCredentials(current.credentials, parsed.credentials.reclassifiedAs, log);
  let { topic, window } = current;
  if (candidates.topic !== undefined) {
    topic = candidates.topic;
    log.info("workflow.slot_collected", { slot: "topic" });
  }
  if (candidates.window !== undefined) {
    window = candidates.window;
    log.info("workflow.slot_collected", { slot: "window" });
  }
  const merged = mergeCredentials(credentials, candidates, log);
  let workflow: ScheduleCallbackWorkflow = { ...current, topic, window, credentials: merged.credentials };
  let account: AccountStatus | undefined;
  let justAuthenticated = false;

  // The interpreter was needed but failed, or the message stayed ambiguous: what the customer meant is not
  // fully known. Values the parser validated on its own are kept, but nothing is authenticated or executed on
  // this turn. If everything needed is present, the workflow goes on hold until an explicit go-ahead.
  const unresolved = turn.interpretationUnavailable || turn.ambiguityUnresolved;
  if (unresolved && workflow.topic !== null && workflow.window !== null && nextSlot(workflow) === null && !workflow.executionOnHold) {
    workflow = { ...workflow, executionOnHold: true };
    log.info("workflow.execution_deferred", { operationId: workflow.operationId, reason: "interpretation_unavailable" });
  }

  // Authenticate as soon as both credentials are present; they are cleared either way.
  if (!unresolved) {
    const step = authenticateStep(workflow, workflow.operationId, log, authThrottle);
    switch (step.kind) {
      case "skipped":
        break;
      case "locked":
        return {
          response: { type: "authentication_failed", reply: WORKFLOW_MESSAGES.authFailedLocked, canRetry: false },
          state: IDLE,
          account: UNVERIFIED,
        };
      case "retry":
        // Same message whichever value was wrong; topic and window are kept.
        return {
          response: { type: "authentication_failed", reply: WORKFLOW_MESSAGES.authFailedRetry, canRetry: true },
          state: {
            status: "active",
            workflow: { ...workflow, credentials: step.credentials, failedAuthAttempts: step.failedAuthAttempts },
          },
          account: UNVERIFIED,
        };
      case "authenticated":
        workflow = { ...workflow, credentials: step.credentials };
        account = { verified: true, kundennummer: step.customer.kundennummer, abschlag: step.customer.abschlag };
        justAuthenticated = true;
        break;
    }
  }

  // Complete information is not permission: a workflow on hold never executes.
  if (
    !unresolved &&
    workflow.credentials.status === "authenticated" &&
    workflow.topic !== null &&
    workflow.window !== null &&
    !workflow.executionOnHold
  ) {
    const result = await callback.scheduleCallback({
      customerId: workflow.credentials.customerId,
      topic: workflow.topic,
      window: workflow.window,
      operationId: workflow.operationId,
    });
    log.info("workflow.completed", { outcome: "callback_scheduled", operationId: workflow.operationId });
    return {
      response: { type: "callback_scheduled", reply: CALLBACK_MESSAGES.scheduled(result.topic, result.window) },
      state: IDLE,
      ...(account === undefined ? {} : { account }),
    };
  }

  // Still collecting or on hold: explain a rejected value, otherwise ask for what is missing.
  const intro = justAuthenticated
    ? `${WORKFLOW_MESSAGES.authenticated} `
    : isStart
      ? `${CALLBACK_MESSAGES.started} `
      : "";
  const deferNote = turn.deferredNow && nextSlot(workflow) !== null ? `${CALLBACK_MESSAGES.deferNoted} ` : "";
  const unavailableNote = turn.interpretationUnavailable ? `${WORKFLOW_MESSAGES.interpretationUnavailable} ` : "";
  const prefix = `${intro}${deferNote}${unavailableNote}`;
  const response: ChatResponse =
    merged.rejected !== null
      ? {
          type: "workflow_prompt",
          reply: `${prefix}${WORKFLOW_MESSAGES.invalid[merged.rejected]}`,
          awaiting: merged.rejected,
        }
      : pendingResponse(workflow, prefix, "ask");
  return { response, state: { status: "active", workflow }, ...(account === undefined ? {} : { account }) };
}

export const callbackWorkflow: WorkflowDefinition<ScheduleCallbackWorkflow, CallbackParsed, CallbackServices> = {
  type: "SCHEDULE_CALLBACK",
  routing: { intent: "SCHEDULE_CALLBACK", description: "The customer wants to be called back by the provider." },
  replies: {
    cancelled: CALLBACK_MESSAGES.cancelled,
    resumed: CALLBACK_MESSAGES.resumed,
    mixedIntent: CALLBACK_MESSAGES.mixedIntent,
  },
  interpreter: callbackInterpreterSpec,
  create: ({ operationId, message }) => ({
    type: "SCHEDULE_CALLBACK",
    topic: null,
    window: null,
    credentials: initialCredentials(),
    failedAuthAttempts: 0,
    // "…Rückruf zum Tarif, aber noch nicht vormerken" defers from the first message on.
    executionOnHold: executionCue(message) === "defer",
    operationId,
  }),
  parse(workflow, message) {
    const awaiting = nextSlot(workflow);
    return {
      // A bare number answers a credential question only; anywhere else it is ambiguous.
      credentials: extractSlots(message, awaiting === "kundennummer" || awaiting === "plz" ? awaiting : null),
      topics: mentioned(TOPIC_PATTERNS, message),
      windows: mentioned(WINDOW_PATTERNS, message),
      question: isQuestionShaped(message),
    };
  },
  interpretationReason: reasonFor,
  // Only labelled credentials count as explicit values; a topic word inside a general question does not.
  hasExplicitValues: ({ credentials }) => {
    const { kundennummer, plz } = credentialCandidates(credentials);
    return (
      credentials.guessedSlot === null &&
      (kundennummer !== undefined || plz !== undefined || credentials.reclassifiedAs !== null)
    );
  },
  hasCandidates: ({ credentials, topics, windows, question }) => {
    const { kundennummer, plz } = credentialCandidates(credentials);
    return kundennummer !== undefined || plz !== undefined || (!question && (topics.length > 0 || windows.length > 0));
  },
  awaiting: nextSlot,
  async advance(workflow, turn, deps, isStart) {
    const result = await processMessage(workflow, turn, deps, isStart);
    // A new workflow always starts unverified, unless this very turn authenticated.
    return isStart ? { ...result, account: result.account ?? UNVERIFIED } : result;
  },
  async recover({ operationId }, { callback, log }) {
    const done = await callback.findOperation(operationId);
    if (done === null) return null;
    log.info("workflow.recovered", { outcome: done.kind, operationId });
    return {
      response: {
        type: "callback_scheduled",
        reply: `${WORKFLOW_MESSAGES.alreadyExecuted} ${CALLBACK_MESSAGES.scheduled(done.topic, done.window)}`,
      },
      state: IDLE,
    };
  },
  pending: pendingResponse,
  contextFor(workflow, history: readonly ConversationMessage[]): CallbackContext {
    const { credentials } = workflow;
    return {
      workflow: workflow.type,
      awaiting: nextSlot(workflow),
      executionOnHold: workflow.executionOnHold,
      topic: workflow.topic,
      window: workflow.window,
      collected:
        credentials.status === "collecting"
          ? (["kundennummer", "plz"] as const).filter((slot) => credentials[slot] !== null)
          : [],
      authenticated: credentials.status === "authenticated",
      recentConversation: history,
    };
  },
  secrets: (workflow) => credentialSecrets(workflow.credentials),
  logFields: (workflow) => ({
    workflowType: workflow.type,
    missing: missingCallbackSlots(workflow).join(",") || null,
    authenticated: workflow.credentials.status === "authenticated",
    operationId: workflow.operationId,
  }),
};
