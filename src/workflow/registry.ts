import type { ConversationMessage } from "../conversation/history";
import type { RouteDecision } from "../llm/router";
import type { LogFields } from "../observability/logger";
import { continueWorkflow, remindWorkflow, startWorkflow, type EngineDefinition } from "./engine";
import type {
  AnyWorkflow,
  ChatTurn,
  WorkflowRuntime,
  WorkflowStart,
  WorkflowStates,
  WorkflowType,
} from "./types";

/*
 * The registry maps every workflow type to a handler: a definition bound to
 * the engine and to the workflow's own services, so callers need only the
 * shared runtime. The orchestrator and the server dispatch through it and
 * contain no workflow-specific branches.
 *
 * Type safety: WorkflowRegistry has one required entry per key of
 * WorkflowStates, and an entry's handler is typed by that key's state, so a
 * missing or mismatched workflow does not compile.
 */

export type WorkflowHandler<W extends AnyWorkflow> = {
  readonly type: W["type"];
  /** The entry router intent that starts this workflow. */
  readonly intent: string;
  /** Untrusted numeric value the router proposed for this workflow, or null. */
  routerHint(decision: RouteDecision): number | null;
  start(input: WorkflowStart, runtime: WorkflowRuntime, history?: readonly ConversationMessage[]): Promise<ChatTurn>;
  continue(
    workflow: W,
    message: string,
    runtime: WorkflowRuntime,
    history?: readonly ConversationMessage[],
  ): Promise<ChatTurn>;
  remind(workflow: W, acknowledgement: string): ChatTurn;
  /** See WorkflowDefinition.recover; null for a workflow without it. */
  recover(workflow: W, runtime: WorkflowRuntime): Promise<ChatTurn | null>;
  /** Credential values the workflow holds right now, for redacting memory. */
  secrets(workflow: W): readonly string[];
  /** Non-sensitive fields for logs. */
  logFields(workflow: W): LogFields;
};

export type WorkflowRegistry = { readonly [K in WorkflowType]: WorkflowHandler<WorkflowStates[K]> };

/** Binds a definition to the engine and to its services. */
export function bindWorkflow<W extends AnyWorkflow, Parsed, Services extends object>(
  definition: EngineDefinition<W, Parsed, Services>,
  services: Services,
): WorkflowHandler<W> {
  return {
    type: definition.type,
    intent: definition.routing.intent,
    routerHint: (decision) => definition.routerHint?.(decision) ?? null,
    start: (input, runtime, history) => startWorkflow(definition, input, { ...runtime, ...services }, history),
    continue: (workflow, message, runtime, history) =>
      continueWorkflow(definition, workflow, message, { ...runtime, ...services }, history),
    remind: (workflow, acknowledgement) => remindWorkflow(definition, workflow, acknowledgement),
    recover: async (workflow, runtime) => (await definition.recover?.(workflow, { ...runtime, ...services })) ?? null,
    secrets: definition.secrets,
    logFields: definition.logFields,
  };
}

/**
 * The handler of an active workflow. TypeScript cannot correlate a union of
 * states with the union of their handlers, so this is the one cast; the
 * registry's own type guarantees the entry exists and matches `workflow.type`.
 */
export function handlerFor(registry: WorkflowRegistry, workflow: AnyWorkflow): WorkflowHandler<AnyWorkflow> {
  return registry[workflow.type] as WorkflowHandler<AnyWorkflow>;
}

/** The handler a routed intent starts, or undefined for an intent no workflow is registered for. */
export function handlerForIntent(registry: WorkflowRegistry, intent: string): WorkflowHandler<AnyWorkflow> | undefined {
  return (Object.values(registry) as WorkflowHandler<AnyWorkflow>[]).find((handler) => handler.intent === intent);
}
