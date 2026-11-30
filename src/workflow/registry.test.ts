import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createInMemoryAbschlagService } from "../app/abschlagService";
import { handleChatMessage } from "../app/chat";
import { createWorkflowRegistry } from "../app/workflows";
import { INTENTS } from "../llm/router";
import { IDLE } from "./types";
import { handlerFor, handlerForIntent, type WorkflowRegistry } from "./registry";

// Dispatch itself (start, continue, remind, log fields) is covered by the existing
// chat, workflow and server tests, which now run through the registry.

const CORE_INTENTS = ["FAQ", "GENERAL", "UNSUPPORTED", "UNCLEAR"];

describe("workflow registry", () => {
  const registry = createWorkflowRegistry({ abschlag: createInMemoryAbschlagService() });

  it("registers exactly the router intents that start a workflow", () => {
    const workflowIntents = Object.values(registry).map((handler) => handler.intent);
    assert.deepEqual(
      [...workflowIntents].sort(),
      INTENTS.filter((intent) => !CORE_INTENTS.includes(intent)).sort(),
    );
    for (const intent of workflowIntents) assert.equal(handlerForIntent(registry, intent)?.intent, intent);
    assert.equal(handlerForIntent(registry, "FAQ"), undefined);
  });

  it("dispatches an active workflow to the handler of its type", () => {
    assert.equal(
      handlerFor(registry, {
        type: "CHANGE_ABSCHLAG",
        operationId: "op",
        executionOnHold: false,
        requestedAmount: null,
        credentials: { status: "collecting", kundennummer: null, plz: null },
        failedAuthAttempts: 0,
      }).type,
      "CHANGE_ABSCHLAG",
    );
  });

  it("fails closed when a routed workflow intent has no registered handler", async () => {
    let operationIds = 0;
    const turn = await handleChatMessage(
      "Ich möchte meinen Abschlag ändern",
      IDLE,
      {
        route: async () => ({ intent: "CHANGE_ABSCHLAG", requestedAmount: 90 }),
        abschlag: createInMemoryAbschlagService(),
        workflows: {} as WorkflowRegistry,
        newOperationId: () => `op-${++operationIds}`,
      },
    );
    assert.equal(turn.response.type, "fallback");
    assert.equal(turn.state, IDLE);
    assert.equal(operationIds, 0, "no workflow instance was created");
  });
});
