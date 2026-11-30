import { bindWorkflow, type WorkflowRegistry } from "../workflow/registry";
import { abschlagWorkflow, type AbschlagServices } from "./abschlagWorkflow";

/** The side-effect services of all workflows. Each workflow takes only its own. */
export type WorkflowServices = AbschlagServices;

/**
 * The one place that names the concrete workflows. Adding a workflow means a
 * line in WorkflowStates (workflow/types.ts) and an entry here.
 */
export function createWorkflowRegistry(services: WorkflowServices): WorkflowRegistry {
  return {
    CHANGE_ABSCHLAG: bindWorkflow(abschlagWorkflow, services),
  };
}
