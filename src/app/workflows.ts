import { bindWorkflow, type WorkflowRegistry } from "../workflow/registry";
import { abschlagWorkflow, type AbschlagServices } from "./abschlagWorkflow";
import { callbackWorkflow } from "./callbackWorkflow";
import type { CallbackServices } from "./callbackService";

/**
 * The side-effect services of all workflows. Each workflow takes only its own. Idempotency lives in
 * these services, so they must outlive a conversation: create them once (the server does) and pass
 * the same instances to every turn.
 */
export type WorkflowServices = AbschlagServices & CallbackServices;

/**
 * The one place that names the concrete workflows. Adding a workflow means a
 * line in WorkflowStates (workflow/types.ts) and an entry here.
 */
export function createWorkflowRegistry(services: WorkflowServices): WorkflowRegistry {
  return {
    CHANGE_ABSCHLAG: bindWorkflow(abschlagWorkflow, services),
    SCHEDULE_CALLBACK: bindWorkflow(callbackWorkflow, services),
  };
}
