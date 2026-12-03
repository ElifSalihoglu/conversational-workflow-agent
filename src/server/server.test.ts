import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, afterEach, before, beforeEach, describe, it, mock } from "node:test";
import { createInMemoryAbschlagService } from "../app/abschlagService";
import { WORKFLOW_MESSAGES } from "../app/workflowMessages";
import { FAQ_FALLBACK_MESSAGE } from "../app/chat";
import { FAQ } from "../data/faq";
import { RouterError, type Router } from "../llm/router";
import { createChatServer } from "./server";

const SECRET_DETAIL = "401 Incorrect API key provided: sk-test-secret";
const PRIVATE_MESSAGE = "faq Kundennummer 48213 PLZ 50667";

class FakeApiError extends Error {
  readonly status = 401;
  readonly code = "invalid_api_key";
}

/** Fake router: never calls OpenAI. Counts calls to prove workflow turns skip it. */
let routerCalls = 0;
const fakeRoute: Router = async (message) => {
  routerCalls += 1;
  if (message === "boom") {
    throw new RouterError("Routing request failed", { cause: new FakeApiError(SECRET_DETAIL) });
  }
  if (message.startsWith("faq")) {
    return { intent: "FAQ", faqId: "abschlag-effective-date" };
  }
  if (message.includes("ändern")) {
    return { intent: "CHANGE_ABSCHLAG", requestedAmount: 90 };
  }
  return { intent: "UNSUPPORTED" };
};

type LogLine = Record<string, unknown>;
type Body = Record<string, unknown>;

describe("chat server", () => {
  const abschlag = createInMemoryAbschlagService();
  // interpret: null keeps the real LLM interpreter out of the tests.
  const server = createChatServer({ route: fakeRoute, abschlag, interpret: null });
  let baseUrl = "";
  let logs: LogLine[] = [];
  let rawLogs: string[] = [];

  before(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(() => {
    server.close();
  });

  // Capture log lines instead of printing them.
  beforeEach(() => {
    logs = [];
    rawLogs = [];
    routerCalls = 0;
    const capture = (line: unknown) => {
      rawLogs.push(String(line));
      logs.push(JSON.parse(String(line)) as LogLine);
    };
    mock.method(console, "log", capture);
    mock.method(console, "error", capture);
  });

  afterEach(() => {
    mock.restoreAll();
  });

  const postChat = (body: string) =>
    fetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });

  const send = async (message: string, conversationId?: string): Promise<Body> => {
    const res = await postChat(JSON.stringify({ message, conversationId }));
    assert.equal(res.status, 200);
    return (await res.json()) as Body;
  };

  it("returns the structured faq response with a conversationId", async () => {
    const body = await send("faq");
    assert.match(String(body.conversationId), /^[0-9a-f-]{36}$/);
    const { conversationId: _id, ...response } = body;
    assert.deepEqual(response, {
      type: "faq",
      reply: FAQ["abschlag-effective-date"].answer,
      faqId: "abschlag-effective-date",
    });
  });

  it("returns the structured fallback response", async () => {
    const { conversationId: _id, ...response } = await send("PayPal?");
    assert.deepEqual(response, { type: "fallback", reply: FAQ_FALLBACK_MESSAGE });
  });

  it("runs the change workflow across requests with one router call", async () => {
    const first = await send("Ich möchte meinen Abschlag auf 90 Euro ändern.");
    const id = String(first.conversationId);
    assert.equal(first.awaiting, "kundennummer");

    const second = await send("48213", id);
    assert.equal(second.conversationId, id);
    assert.equal(second.awaiting, "plz");

    const third = await send("50667", id);
    assert.equal(third.type, "abschlag_changed");
    assert.deepEqual(third.account, { verified: true, kundennummer: "48213", abschlag: 80 });
    assert.equal(first.account && JSON.stringify(first.account), '{"verified":false}');
    assert.equal(second.account, undefined);
    assert.equal(third.reply, WORKFLOW_MESSAGES.changed(90));
    assert.equal(routerCalls, 1);
    const effect = abschlag.appliedEffects.at(-1);
    assert.equal(effect?.kind, "change_scheduled");
    assert.equal(effect?.customerId, "48213");
    assert.equal(effect?.kind === "change_scheduled" && effect.newAmount, 90);
  });

  it("keeps requestId, conversationId and operationId separate", async () => {
    const turns = [];
    let conversationId: string | undefined;
    for (const message of ["Ich möchte meinen Abschlag auf 90 Euro ändern.", "48213", "50667"]) {
      const res = await postChat(JSON.stringify({ message, conversationId }));
      const body = (await res.json()) as Body;
      conversationId = String(body.conversationId);
      turns.push({ requestId: res.headers.get("x-request-id"), conversationId });
    }

    const requestIds = new Set(turns.map((t) => t.requestId));
    assert.equal(requestIds.size, 3, "one requestId per HTTP request");
    assert.equal(new Set(turns.map((t) => t.conversationId)).size, 1, "one conversationId per chat");

    const operationIds = new Set(
      logs.filter((l) => typeof l.operationId === "string").map((l) => String(l.operationId)),
    );
    assert.equal(operationIds.size, 1, "one operationId for the one logical change");
    const [operationId] = operationIds;
    assert.ok(operationId !== undefined && !requestIds.has(operationId) && operationId !== conversationId);
    assert.equal(abschlag.appliedEffects.at(-1)?.operationId, operationId);

    // Every line of the conversation carries its conversationId.
    assert.ok(logs.filter((l) => l.event !== "chat.invalid_request").every((l) => l.conversationId === conversationId));
  });

  it("keeps separate state per conversation", async () => {
    const a = await send("Abschlag auf 90 Euro ändern");
    const b = await send("faq");
    const aNext = await send("48213", String(a.conversationId));
    const bNext = await send("PayPal?", String(b.conversationId));
    assert.equal(aNext.awaiting, "plz");
    assert.equal(bNext.type, "fallback");
  });

  it("starts a new conversation with a server-generated id for an unknown id", async () => {
    const unknown = "00000000-0000-4000-8000-000000000000";
    const body = await send("48213", unknown);
    assert.notEqual(body.conversationId, unknown);
    assert.equal(body.type, "fallback", "an unknown id never resumes a workflow");
  });

  it("rejects a malformed conversationId with 400", async () => {
    const res = await postChat(JSON.stringify({ message: "faq", conversationId: "abc" }));
    assert.equal(res.status, 400);
  });

  it("logs the request lifecycle under one requestId", async () => {
    const res = await postChat(JSON.stringify({ message: "faq" }));
    await res.json();
    const requestId = res.headers.get("x-request-id");

    assert.match(requestId ?? "", /^[0-9a-f-]{36}$/);
    assert.deepEqual(
      logs.map((l) => l.event),
      ["chat.request", "chat.context", "conversation.route", "chat.response"],
    );
    for (const line of logs) {
      assert.equal(line.requestId, requestId);
    }
    assert.equal(logs[0]?.messageLength, 3);
    assert.equal(logs[2]?.intent, "FAQ");
    assert.equal(logs[2]?.faqId, "abschlag-effective-date");
    assert.equal(typeof logs[2]?.latencyMs, "number");
    assert.equal(logs[3]?.type, "faq");
    assert.equal(typeof logs[3]?.durationMs, "number");
  });

  it("uses a different requestId for each request", async () => {
    const first = await postChat(JSON.stringify({ message: "faq" }));
    const second = await postChat(JSON.stringify({ message: "faq" }));
    assert.notEqual(first.headers.get("x-request-id"), second.headers.get("x-request-id"));
  });

  it("never logs the message text or credentials, including during the workflow", async () => {
    await send(PRIVATE_MESSAGE);
    const first = await send("Abschlag auf 90 Euro ändern");
    await send("48213", String(first.conversationId));
    await send("50667", String(first.conversationId));

    const allLogs = rawLogs.join("\n");
    assert.ok(!allLogs.includes("48213"), "no Kundennummer");
    assert.ok(!allLogs.includes("50667"), "no PLZ");
    assert.ok(!allLogs.includes("Kundennummer"), "no message text");
    assert.ok(allLogs.includes(String(first.conversationId)), "conversationId is logged for tracing");
    assert.ok(allLogs.includes('"event":"workflow.slot_collected"'));
    assert.ok(allLogs.includes('"event":"authentication.result"'));
  });

  it("hides error details from the browser and logs only a safe summary", async () => {
    const res = await postChat(JSON.stringify({ message: "boom" }));
    const text = await res.text();

    assert.equal(res.status, 500);
    assert.deepEqual(JSON.parse(text), {
      error: "Es ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.",
    });
    for (const leak of ["sk-", "401", "RouterError", "stack"]) {
      assert.ok(!text.includes(leak), `response must not contain ${leak}`);
    }

    const errorLine = logs.find((l) => l.event === "chat.error");
    assert.ok(errorLine, "chat.error is logged");
    assert.equal(errorLine.requestId, res.headers.get("x-request-id"));
    assert.equal(errorLine.errorName, "RouterError");
    assert.equal(errorLine.causeStatus, 401);
    assert.equal(errorLine.causeCode, "invalid_api_key");
    assert.equal(typeof errorLine.durationMs, "number");
    assert.ok(!rawLogs.join("\n").includes("sk-test-secret"), "logs must not contain the error message");
  });

  it("rejects invalid request bodies with 400 and logs them", async () => {
    for (const body of ["not json", "{}", "null", '{"message": 42}', '{"message": "   "}']) {
      const res = await postChat(body);
      assert.equal(res.status, 400, body);
    }
    const tooLong = await postChat(JSON.stringify({ message: "x".repeat(1001) }));
    assert.equal(tooLong.status, 400);
    // A valid message in an oversized body is rejected before it is parsed.
    const oversized = await postChat(JSON.stringify({ message: "faq", padding: "x".repeat(10_000) }));
    assert.equal(oversized.status, 400);
    assert.equal(routerCalls, 0);
    assert.ok(logs.every((l) => l.event === "chat.invalid_request"));
    assert.equal(logs.length, 7);
  });

  it("serves only POST /api/chat: no UI, no static files", async () => {
    for (const path of ["/", "/index.html", "/../.env", "/api/chat"]) {
      const res = await fetch(`${baseUrl}${path}`);
      assert.equal(res.status, 404, `GET ${path}`);
      assert.ok(!(await res.text()).includes("OPENAI"), "no configuration is ever served");
    }
  });
});
