/*
 * Short-term conversation memory over HTTP: history and workflow state are
 * kept per conversationId, bounded, digit-masked, and never shared.
 * Fake router and interpreter; no OpenAI calls.
 */
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, afterEach, before, beforeEach, describe, it, mock } from "node:test";
import { createInMemoryAbschlagService } from "../app/abschlagService";
import { CONTEXT_TOKEN_BUDGETS, MAX_HISTORY_MESSAGES, appendGeneralExchange, estimateTokens, type ConversationMessage } from "../conversation/history";
import { createInMemoryConversationStore } from "../conversation/store";
import type { Router } from "../llm/router";
import type { WorkflowContext, WorkflowInterpreter } from "../llm/workflowInterpreter";
import { createChatServer } from "./server";

const routerHistories: (readonly ConversationMessage[])[] = [];
const route: Router = async (message, _call, history) => {
  routerHistories.push(history ?? []);
  if (message.includes("ändern")) return { intent: "CHANGE_ABSCHLAG", requestedAmount: null };
  if (message.includes("oft")) return { intent: "FAQ", faqId: "abschlag-change-frequency" };
  return { intent: "UNSUPPORTED" };
};

const contexts: WorkflowContext[] = [];
const interpret: WorkflowInterpreter = async (message, context) => {
  contexts.push(context);
  return message.includes("berechnet") ? { kind: "FAQ", faqId: "abschlag-calculation" } : { kind: "UNCLEAR" };
};

type Body = Record<string, unknown>;

describe("conversation memory over HTTP", () => {
  const store = createInMemoryConversationStore();
  const server = createChatServer({ route, interpret, store, abschlag: createInMemoryAbschlagService() });
  let baseUrl = "";
  let rawLogs: string[] = [];

  before(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => {
    server.close();
  });
  beforeEach(() => {
    contexts.length = 0;
    routerHistories.length = 0;
    rawLogs = [];
    mock.method(console, "log", (line: unknown) => rawLogs.push(String(line)));
    mock.method(console, "error", (line: unknown) => rawLogs.push(String(line)));
  });
  afterEach(() => {
    mock.restoreAll();
  });

  const send = async (message: string, conversationId?: string): Promise<Body> => {
    const res = await fetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message, conversationId }),
    });
    assert.equal(res.status, 200);
    return (await res.json()) as Body;
  };
  const idOf = (body: Body): string => {
    assert.equal(typeof body.conversationId, "string");
    return body.conversationId as string;
  };

  it("keeps history and workflow state of two conversations apart", async () => {
    const a = idOf(await send("Abschlag auf 90 Euro ändern"));
    await send("48213", a);
    const b = idOf(await send("Abschlag auf 100 Euro ändern"));
    assert.notEqual(a, b);

    const question = await send("Wie wird der Abschlag berechnet?", b);
    assert.equal(question.type, "faq");
    const [contextB] = contexts;
    assert.equal(contextB?.requestedAmount, 100);
    assert.deepEqual(contextB?.collected, [], "B has no Kundennummer; A's is not visible");
    assert.equal(contextB?.recentConversation.length, 2, "only B's own first exchange");
    assert.ok(!JSON.stringify(contextB).includes("90 Euro"));

    // A continues with its own state and completes with its own amount.
    const done = await send("50667", a);
    assert.equal(done.type, "abschlag_changed");
    assert.equal(done.newAmount, 90);
    const recordB = await store.get(b);
    assert.equal(recordB?.state.status, "active");
  });

  it("a new conversation starts with empty history and idle state", async () => {
    const a = idOf(await send("Abschlag auf 90 Euro ändern"));
    await send("48213", a);

    // No id and an unknown id both start fresh; nothing from A is inherited.
    for (const unknownId of [undefined, "00000000-0000-4000-8000-000000000000"]) {
      const first = await send("Abschlag ändern", unknownId);
      const fresh = idOf(first);
      assert.notEqual(fresh, a);
      assert.equal(first.type, "workflow_prompt");
      assert.equal(first.awaiting, "amount", "the new workflow has no amount from A");
      const record = await store.get(fresh);
      assert.equal(record?.history.length, 2, "only its own first exchange");
    }
  });

  it(`stores at most ${MAX_HISTORY_MESSAGES} digit-masked messages per conversation`, async () => {
    const id = idOf(await send("Wie oft kann ich den Abschlag ändern? Kundennummer 48213"));
    for (let i = 0; i < 10; i += 1) {
      await send("Wie oft kann ich wechseln?", id);
    }
    await send("Abschlag auf 90 Euro ändern", id);
    await send("Wie wird der Abschlag berechnet?", id);

    const record = await store.get(id);
    assert.equal(record?.history.length, MAX_HISTORY_MESSAGES);
    assert.equal(contexts.at(-1)?.recentConversation.length, MAX_HISTORY_MESSAGES);
    assert.ok(!JSON.stringify(record?.history).match(/\d/), "no digits in stored history");
  });

  it("never stores e-mail addresses, IBANs or labelled passwords in the history", async () => {
    const id = idOf(await send("Wie oft kann ich wechseln? Mail max@example.com, IBAN DE89 3704 0044 0532 0130 00, Passwort geheim99"));
    const stored = JSON.stringify((await store.get(id))?.history);
    assert.ok(!/max@example|DE89|geheim|\d/.test(stored), stored);
  });

  it("re-redacts retained general context when a credential becomes known, and keeps quantities", () => {
    const context = appendGeneralExchange([], "Meine Nummer ist ABC-77, ich habe 400 Watt", "Ok", []);
    const later = appendGeneralExchange(context, "Weiter", "Gern", ["ABC-77"]);
    assert.ok(!JSON.stringify(later).includes("ABC-77"));
    assert.ok(JSON.stringify(later).includes("400 Watt"));
  });

  it("budgets what the router receives without truncating or changing the stored history", async () => {
    const long = "wort ".repeat(160).trim(); // 799 characters, about 267 estimated tokens
    const id = idOf(await send(long));
    for (let i = 0; i < 3; i += 1) await send(long, id);

    const seen = routerHistories.at(-1) ?? [];
    const tokens = seen.reduce((sum, m) => sum + estimateTokens(m.content), 0);
    assert.ok(seen.length > 0 && seen.length < MAX_HISTORY_MESSAGES, "the oldest messages were dropped");
    assert.ok(tokens <= CONTEXT_TOKEN_BUDGETS.router, `${tokens} estimated tokens`);

    const stored = (await store.get(id))?.history ?? [];
    assert.equal(stored.length, MAX_HISTORY_MESSAGES, "storage keeps its own bound");
    assert.ok(stored.filter((m) => m.role === "user").every((m) => m.content === long), "stored messages are complete");
    const logged = rawLogs.filter((l) => l.includes('"event":"chat.context"')).at(-1) ?? "";
    assert.match(logged, /"routerDropped":\d+/);
    assert.ok(!logged.includes("wort"), "counts only");
  });

  it("never logs the message text or history", async () => {
    const id = idOf(await send("Abschlag auf 90 Euro ändern"));
    await send("Wie wird der Abschlag berechnet?", id);
    const text = rawLogs.join("\n");
    assert.ok(text.includes('"event":"workflow.interpretation"'));
    assert.ok(!text.includes("berechnet") && !text.includes("ändern"));
  });
});
