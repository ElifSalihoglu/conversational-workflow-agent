/*
 * What the local demo setup relies on: header checks and the demo mode without
 * OpenAI.
 */
import assert from "node:assert/strict";
import { request, type OutgoingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, it, mock, type TestContext } from "node:test";
import { DEMO_DEPENDENCIES, resolveLlmMode } from "./llmMode";
import { createChatServer, type ChatServerDependencies } from "./server";

async function setup(t: TestContext, dependencies: ChatServerDependencies) {
  const server = createChatServer(dependencies);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;

  /** node:http, because fetch does not let a caller choose Host. */
  const send = (headers: OutgoingHttpHeaders, body?: object, path = "/api/chat") =>
    new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path, method: body ? "POST" : "GET", headers }, (res) => {
        let text = "";
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => resolve({ status: res.statusCode!, body: JSON.parse(text) }));
      });
      req.on("error", reject);
      req.end(body && JSON.stringify(body));
    });
  return { send };
}

describe("local demo setup", () => {
  beforeEach(() => {
    mock.method(console, "log", () => {});
    mock.method(console, "error", () => {});
  });
  afterEach(() => mock.restoreAll());

  it("serves only requests addressed to it, from local pages, with a JSON body", async (t) => {
    let routed = 0;
    const route = async () => (routed++, { intent: "UNSUPPORTED" as const });
    const { send } = await setup(t, { route, interpret: null, converse: null, allowedHosts: ["backend"] });
    const json = { "content-type": "application/json" };
    const cases: [string, OutgoingHttpHeaders, number][] = [
      ["plain local client", json, 200],
      ["behind the proxy of the compose frontend", { ...json, host: "backend:3000", origin: "http://localhost:5173" }, 200],
      ["parameters and case", { "content-type": "Application/JSON; charset=utf-8", host: "LocalHost:9" }, 200],
      ["IPv6 loopback", { ...json, host: "[::1]:3000", origin: "http://[::1]:5173" }, 200],
      ["rebound domain", { ...json, host: "evil.example:3000" }, 403],
      ["lookalike host", { ...json, host: "localhost.evil.example" }, 403],
      ["foreign page", { ...json, origin: "https://evil.example" }, 403],
      ["lookalike origin", { ...json, origin: "http://127.0.0.1.evil.example" }, 403],
      ["sandboxed page", { ...json, origin: "null" }, 403],
      ["form-like type", { "content-type": "text/plain" }, 415],
      ["no type", {}, 415],
    ];
    for (const [name, headers, status] of cases) {
      assert.equal((await send(headers, { message: "Frage" })).status, status, name);
    }
    // Refused requests never reach a turn.
    assert.equal(routed, cases.filter(([, , status]) => status === 200).length);
    assert.equal((await send({}, undefined, "/health")).status, 200);
    assert.equal((await send({ host: "evil.example" }, undefined, "/health")).status, 403);
  });

  it("runs both workflows in demo mode without any model", async (t) => {
    const { send } = await setup(t, DEMO_DEPENDENCIES);
    const converse = async (...messages: string[]) => {
      const types: unknown[] = [];
      let conversationId: unknown = null;
      for (const message of messages) {
        const { body } = await send({ "content-type": "application/json" }, { message, conversationId });
        conversationId = body.conversationId;
        types.push(body.type);
      }
      return types;
    };
    const credentials = "Kundennummer 48213 PLZ 50667";
    assert.deepEqual(await converse("Ich möchte meinen Abschlag auf 90 Euro ändern", credentials), [
      "workflow_prompt",
      "abschlag_changed",
    ]);
    assert.deepEqual(await converse("Bitte rufen Sie mich zurück", credentials, "Tarif", "vormittags"), [
      "workflow_prompt",
      "workflow_prompt",
      "workflow_prompt",
      "callback_scheduled",
    ]);
    assert.deepEqual(await converse("Wie funktioniert eine Wärmepumpe?"), ["fallback"]);
  });

  it("calls OpenAI unless demo mode is chosen, and refuses a live mode that cannot work", () => {
    assert.equal(resolveLlmMode({}), "live");
    assert.equal(resolveLlmMode({ LLM_MODE: "demo", OPENAI_API_KEY: "test-key" }), "demo");
    assert.equal(resolveLlmMode({ LLM_MODE: "live", OPENAI_API_KEY: "test-key" }), "live");
    assert.throws(() => resolveLlmMode({ LLM_MODE: "live" }), /OPENAI_API_KEY/);
    assert.throws(() => resolveLlmMode({ LLM_MODE: "offline" }), /LLM_MODE/);
  });
});
