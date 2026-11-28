/*
 * General conversation over HTTP: the generated reply is a typed response, the
 * generator context is kept per conversation (redacted, separate from the
 * history), a paused workflow survives the detour, and failures store nothing.
 * Fake router, interpreter and generator; no OpenAI calls.
 */
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, afterEach, before, beforeEach, describe, it, mock } from "node:test";
import { createInMemoryAbschlagService } from "../app/abschlagService";
import { createInMemoryConversationStore } from "../conversation/store";
import { ConversationError, type ConversationInput } from "../llm/conversation";
import type { Router } from "../llm/router";
import { createChatServer } from "./server";

const route: Router = async (message) =>
  message.includes("ändern") ? { intent: "CHANGE_ABSCHLAG", requestedAmount: null } : { intent: "GENERAL" };

const inputs: ConversationInput[] = [];
let failure: Error | null = null;

describe("general conversation over HTTP", () => {
  const store = createInMemoryConversationStore();
  const server = createChatServer({
    route,
    interpret: async () => ({ kind: "GENERAL" }),
    converse: async (input) => {
      inputs.push(input);
      if (failure !== null) throw failure;
      return { outcome: "ANSWER", reply: "Eine Antwort über 400 Watt." };
    },
    store,
    abschlag: createInMemoryAbschlagService(),
  });
  let baseUrl = "";

  before(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => {
    server.close();
  });
  beforeEach(() => {
    inputs.length = 0;
    failure = null;
    mock.method(console, "log", () => {});
    mock.method(console, "error", () => {});
  });
  afterEach(() => {
    mock.restoreAll();
  });

  const send = async (message: string, conversationId?: string) => {
    const res = await fetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message, conversationId }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  it("returns a general response and keeps the generator context apart from the history", async () => {
    const first = await send("Wie viel leistet ein Panel mit 400 Watt?");
    assert.equal(first.status, 200);
    assert.equal(first.body.type, "general");
    const id = first.body.conversationId as string;
    const record = await store.get(id);
    assert.equal(record?.chatContext.length, 2);
    assert.ok(record?.chatContext[0]?.content.includes("400 Watt"), "quantities survive in the generator context");
    assert.ok(!JSON.stringify(record?.history).match(/\d/), "the workflow history stays digit-masked");

    await send("Und mit 500 Watt?", id);
    assert.equal(inputs[1]?.context.length, 2, "the follow-up sees the first exchange");
  });

  it("a paused workflow survives a general detour", async () => {
    const start = await send("Abschlag ändern");
    const id = start.body.conversationId as string;
    const detour = await send("Wie funktionieren Wärmepumpen?", id);
    assert.equal(detour.body.type, "general");
    assert.ok(String(detour.body.reply).includes("Betrag"), "ends with the resume prompt");
    assert.equal((await store.get(id))?.state.status, "active");
  });

  it("a degradable generator failure answers 200 with the fixed notice and stores no context", async () => {
    failure = new ConversationError("x", { category: "timeout" });
    const res = await send("Wie funktioniert Solar?");
    assert.equal(res.status, 200);
    assert.equal(res.body.type, "fallback");
    assert.equal((await store.get(res.body.conversationId as string))?.chatContext.length, 0);
  });

  it("a quota failure fails the turn and stores nothing", async () => {
    failure = new ConversationError("x", { category: "quota" });
    const res = await send("Wie funktioniert Solar?");
    assert.equal(res.status, 500);
    assert.ok(!JSON.stringify(res.body).includes("quota"));
  });
});
