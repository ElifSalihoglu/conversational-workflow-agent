/*
 * HTTP behaviour when the LLM fails: status codes, no leaked details, the
 * stored conversation stays as it was, and a resend works. No network.
 */
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import OpenAI from "openai";
import { createInMemoryAbschlagService } from "../app/abschlagService";
import { WORKFLOW_MESSAGES } from "../app/workflowMessages";
import { createInMemoryConversationStore } from "../conversation/store";
import type { LlmErrorCategory } from "../llm/reliability";
import { RouterError, routeMessage, type Router } from "../llm/router";
import { WorkflowInterpreterError, type WorkflowInterpreter } from "../llm/workflowInterpreter";
import { createChatServer } from "./server";

const SECRET = "Incorrect API key provided: sk-test-secret";
const UNAVAILABLE = "Der Assistent ist gerade nicht erreichbar. Bitte versuchen Sie es in einem Moment erneut.";
const GENERIC = "Es ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.";

const sdk = (status: number) => OpenAI.APIError.generate(status, { error: { message: SECRET } }, undefined, new Headers());
const routerFailure = (category: LlmErrorCategory, cause?: unknown) =>
  new RouterError("Routing request failed", { category, ...(cause === undefined ? {} : { cause }) });

type LogLine = Record<string, unknown>;
type Body = Record<string, unknown>;

async function withServer(
  options: { route: Router; interpret?: WorkflowInterpreter | null },
  body: (api: {
    post: (message: string, conversationId?: string) => Promise<{ status: number; body: Body; requestId: string | null }>;
    store: ReturnType<typeof createInMemoryConversationStore>;
    abschlag: ReturnType<typeof createInMemoryAbschlagService>;
    logs: LogLine[];
    rawLogs: string[];
  }) => Promise<void>,
): Promise<void> {
  const logs: LogLine[] = [];
  const rawLogs: string[] = [];
  const capture = (line: unknown) => {
    rawLogs.push(String(line));
    logs.push(JSON.parse(String(line)) as LogLine);
  };
  mock.method(console, "log", capture);
  mock.method(console, "error", capture);
  const store = createInMemoryConversationStore();
  const abschlag = createInMemoryAbschlagService();
  let operation = 0;
  const server = createChatServer({
    route: options.route,
    interpret: options.interpret ?? null,
    store,
    abschlag,
    newOperationId: () => `op-${++operation}`,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await body({
      post: async (message, conversationId) => {
        const res = await fetch(`${baseUrl}/api/chat`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ message, conversationId }),
        });
        return { status: res.status, body: (await res.json()) as Body, requestId: res.headers.get("x-request-id") };
      },
      store,
      abschlag,
      logs,
      rawLogs,
    });
  } finally {
    server.close();
  }
}

describe("router failure", () => {
  afterEach(() => mock.restoreAll());

  it("is a retryable 503 for failures that can go away, a generic 500 for the rest", async () => {
    const cases: [string, Error, number][] = [
      ["rate_limit", routerFailure("rate_limit", sdk(429)), 503],
      ["timeout", routerFailure("timeout", new OpenAI.APIConnectionTimeoutError()), 503],
      ["network", routerFailure("network", new OpenAI.APIConnectionError({ message: "reset" })), 503],
      ["server", routerFailure("server", sdk(502)), 503],
      ["category derived from the cause", new RouterError("Routing request failed", { cause: sdk(503) }), 503],
      ["authentication", routerFailure("authentication", sdk(401)), 500],
      ["quota", routerFailure("quota", sdk(429)), 500],
      ["configuration", routerFailure("configuration", sdk(404)), 500],
      ["refusal", routerFailure("refusal"), 500],
      ["incomplete", routerFailure("incomplete"), 500],
      ["invalid_output", routerFailure("invalid_output"), 500],
      ["plain error", new Error(SECRET), 500],
      ["router error without category", new RouterError("Routing request failed"), 500],
    ];
    for (const [name, error, status] of cases) {
      await withServer(
        {
          route: async () => {
            throw error;
          },
        },
        async ({ post, logs, rawLogs }) => {
          const res = await post("Hallo Welt");
          assert.equal(res.status, status, name);
          assert.deepEqual(res.body, { error: status === 503 ? UNAVAILABLE : GENERIC }, name);
          assert.ok(!JSON.stringify(res.body).includes("sk-"), name);
          const line = logs.find((l) => l.event === "chat.error");
          assert.ok(line, name);
          assert.equal(line.requestId, res.requestId, name);
          assert.ok(!rawLogs.join("\n").includes("sk-test-secret"), `${name}: log must not contain the error message`);
        },
      );
    }
  });

  it("logs the category of the failure", async () => {
    await withServer({ route: async () => { throw routerFailure("rate_limit", sdk(429)); } }, async ({ post, logs }) => {
      await post("Hallo Welt");
      assert.equal(logs.find((l) => l.event === "chat.error")?.llmCategory, "rate_limit");
    });
    await withServer({ route: async () => { throw new Error("boom"); } }, async ({ post, logs }) => {
      await post("Hallo Welt");
      assert.equal(logs.find((l) => l.event === "chat.error")?.llmCategory, null);
    });
  });

  it("stores nothing for a failed first message, and a resend succeeds", async () => {
    let fail = true;
    await withServer(
      {
        route: async () => {
          if (fail) throw routerFailure("server", sdk(503));
          return { intent: "FAQ", faqId: "abschlag-effective-date" };
        },
      },
      async ({ post, store }) => {
        const failed = await post("Wann gilt der neue Abschlag?");
        assert.equal(failed.status, 503);
        assert.equal(failed.body.conversationId, undefined, "no conversation was issued");
        fail = false;
        const resent = await post("Wann gilt der neue Abschlag?");
        assert.equal(resent.status, 200);
        assert.equal(resent.body.type, "faq");
        assert.ok(await store.get(String(resent.body.conversationId)));
      },
    );
  });
});

describe("a failed turn inside a workflow", () => {
  afterEach(() => mock.restoreAll());

  const route: Router = async () => ({ intent: "CHANGE_ABSCHLAG", requestedAmount: 90 });

  it("keeps the stored state and history, and the change completes after a resend, once", async () => {
    let interpreterError: Error | null = new WorkflowInterpreterError("Interpretation request failed", {
      category: "authentication",
      cause: sdk(401),
    });
    const interpret: WorkflowInterpreter = async () => {
      if (interpreterError) throw interpreterError;
      return { kind: "UNSUPPORTED" };
    };
    await withServer({ route, interpret }, async ({ post, store, abschlag }) => {
      const first = await post("Ich möchte meinen Abschlag auf 90 Euro ändern.");
      const id = String(first.body.conversationId);
      const before = await store.get(id);

      const failed = await post("Wie wird der Abschlag berechnet?", id);
      assert.equal(failed.status, 500);
      assert.deepEqual(failed.body, { error: GENERIC });
      assert.deepEqual(await store.get(id), before, "state and history are exactly as before the failed turn");

      interpreterError = null;
      assert.equal((await post("48213", id)).body.reply, WORKFLOW_MESSAGES.ask.plz);
      const done = await post("50667", id);
      assert.equal(done.body.type, "abschlag_changed");
      assert.equal(abschlag.appliedEffects.length, 1);
      assert.deepEqual(abschlag.appliedEffects.map((e) => e.operationId), ["op-1"]);
    });
  });

  it("answers 200 with the notice when only the interpreter is unavailable, and applies nothing from it", async () => {
    const interpret: WorkflowInterpreter = async () => {
      throw new WorkflowInterpreterError("Interpretation request failed", { category: "timeout", cause: new OpenAI.APIConnectionTimeoutError() });
    };
    await withServer({ route, interpret }, async ({ post, store, abschlag }) => {
      const first = await post("Ich möchte meinen Abschlag auf 90 Euro ändern.");
      const id = String(first.body.conversationId);
      const before = await store.get(id);
      const degraded = await post("ich wohne in 50667", id);
      assert.equal(degraded.status, 200);
      assert.equal(degraded.body.reply, `${WORKFLOW_MESSAGES.interpretationUnavailable} ${WORKFLOW_MESSAGES.ask.kundennummer}`);
      assert.equal(degraded.body.account, undefined);
      assert.deepEqual((await store.get(id))?.state, before?.state);
      assert.deepEqual(abschlag.appliedEffects, []);
    });
  });
});

describe("LLM log events through the server", () => {
  afterEach(() => mock.restoreAll());
  beforeEach(() => mock.restoreAll());

  it("carry the request and conversation correlation and no message text", async () => {
    const MESSAGE = "Meine Kundennummer 48213 und PLZ 50667 sind privat";
    const client = {
      responses: {
        parse: async () => ({
          status: "completed",
          output_parsed: { intent: "UNSUPPORTED", faqId: null, requestedAmount: null },
          output: [],
          usage: { input_tokens: 40, output_tokens: 5, total_tokens: 45 },
          _request_id: "req_abc",
        }),
      },
    } as unknown as OpenAI;
    await withServer({ route: (message, call) => routeMessage(message, client, call) }, async ({ post, logs, rawLogs }) => {
      const res = await post(MESSAGE);
      assert.equal(res.status, 200);
      const line = logs.find((l) => l.event === "llm.request");
      assert.ok(line);
      assert.equal(line.requestId, res.requestId);
      assert.equal(line.conversationId, res.body.conversationId);
      assert.equal(line.component, "router");
      assert.equal(line.outcome, "ok");
      assert.equal(line.totalTokens, 45);
      assert.equal(line.openaiRequestId, "req_abc");
      const all = rawLogs.join("\n");
      assert.ok(!all.includes("48213") && !all.includes("50667") && !all.includes("privat"));
    });
  });
});
