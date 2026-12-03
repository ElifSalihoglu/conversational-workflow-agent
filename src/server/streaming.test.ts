/*
 * Streaming over HTTP: the real server, the real LLM components with a faked
 * OpenAI client, and the client the frontend uses.
 */
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, it, mock, type TestContext } from "node:test";
import type OpenAI from "openai";
import { ChatApiError, sendChatMessage } from "../../frontend/src/api";
import { errorText, sessionLost } from "../../frontend/src/notices";
import { createInMemoryConversationStore } from "../conversation/store";
import { generateGeneralReply } from "../llm/conversation";
import { createAnswerGenerator } from "../rag/generate";
import { createDocumentAnswerer } from "../rag/runtime";
import type { RetrievedChunk } from "../rag/retrieve";
import { createChatServer, type ChatServerDependencies } from "./server";

type End = "completed" | "incomplete" | "rejected_key";

/** An OpenAI client that answers with `output`, streamed a few characters at a time or at once. */
function model(output: object, end: End = "completed"): OpenAI {
  const text = JSON.stringify(output);
  async function* events() {
    for (let i = 0; i < text.length; i += 3) yield { type: "response.output_text.delta", delta: text.slice(i, i + 3) };
    if (end === "rejected_key") throw Object.assign(new Error("upstream detail"), { status: 401 });
    yield { type: `response.${end}`, response: { status: end, output: [] } };
  }
  return {
    responses: {
      parse: async () => ({ status: "completed", output: [], output_parsed: output }),
      create: () => ({ withResponse: async () => ({ data: events(), request_id: "req_test" }) }),
    },
  } as unknown as OpenAI;
}

const answer = (reply: string | null, outcome = "ANSWER") => ({ outcome, reply });
const generator = (client: OpenAI): NonNullable<ChatServerDependencies["converse"]> => (input, call) =>
  generateGeneralReply(input, client, call);

const REPLY = 'Eine Wärmepumpe nutzt Umweltwärme. Sie "hebt" die Temperatur.\nSo einfach ist das.';
const SENTENCES = ["Eine Wärmepumpe nutzt Umweltwärme.", 'Eine Wärmepumpe nutzt Umweltwärme. Sie "hebt" die Temperatur.'];

// Captured once: setting up several servers in one test must not stack the redirects below.
const realFetch = globalThis.fetch;

async function setup(t: TestContext, dependencies: ChatServerDependencies = {}) {
  const server = createChatServer({
    route: async (message) =>
      message.includes("Abschlag")
        ? { intent: "CHANGE_ABSCHLAG", requestedAmount: 90 }
        : message.includes("Umzug")
          ? { intent: "DOCUMENT_QUESTION" }
          : { intent: "GENERAL" },
    interpret: async () => ({ kind: "GENERAL" }),
    converse: null,
    ...dependencies,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // The frontend calls relative URLs, which the Vite proxy forwards to the server.
  const contentTypes: string[] = [];
  t.mock.method(globalThis, "fetch", async (path: string, init: RequestInit) => {
    const response = await realFetch(`${base}${path}`, init);
    contentTypes.push(response.headers.get("Content-Type")!.split(";")[0]!);
    return response;
  });
  const stream = async (message: string, conversationId: string | null = null) => {
    const drafts: string[] = [];
    const result = await sendChatMessage(message, conversationId, (text) => drafts.push(text)).catch(
      (error: unknown) => error as ChatApiError,
    );
    return { drafts, result, contentType: contentTypes.at(-1) };
  };
  const send = (message: string, conversationId: string | null = null) => sendChatMessage(message, conversationId);
  return { stream, send };
}

const withoutId = ({ conversationId, ...rest }: { conversationId: string }) => (assert.ok(conversationId), rest);

describe("streaming", () => {
  beforeEach(() => {
    mock.method(console, "log", () => {});
    mock.method(console, "error", () => {});
  });
  afterEach(() => mock.restoreAll());

  it("previews finished sentences and ends with the same result as without streaming", async (t) => {
    const { stream, send } = await setup(t, { converse: generator(model(answer(REPLY))) });
    const { drafts, result, contentType } = await stream("Was ist eine Wärmepumpe?");
    assert.equal(contentType, "application/x-ndjson");
    assert.deepEqual(drafts, SENTENCES);
    assert.ok(!(result instanceof ChatApiError));
    assert.deepEqual([result.type, result.reply], ["general", REPLY]);
    assert.deepEqual(withoutId(result), withoutId(await send("Was ist eine Wärmepumpe?")));
  });

  it("never previews what the guard or the model rejects, and replaces drafts of an unusable answer", async (t) => {
    const cases: [string, OpenAI, string[]][] = [
      ["speaks for the provider", model(answer("Gern. Wir bieten dafür Tarife an. Mehr dazu.")), ["Gern."]],
      ["asks for credentials", model(answer("Bitte nennen Sie Ihre Kundennummer. Danke.")), []],
      ["declined despite text", model(answer("Geheim. Sehr geheim.", "DECLINE")), []],
      ["cut off", model(answer("Eins. Zwei"), "incomplete"), ["Eins."]],
    ];
    for (const [name, client, expected] of cases) {
      const { stream } = await setup(t, { converse: generator(client) });
      const { drafts, result } = await stream("Erzähl mir etwas");
      assert.deepEqual(drafts, expected, name);
      assert.ok(!(result instanceof ChatApiError), name);
      assert.equal(result.type, "fallback", name);
    }
  });

  it("reports a failure after the first draft as an error and stores nothing", async (t) => {
    const store = createInMemoryConversationStore();
    const set = t.mock.method(store, "set");
    const { stream } = await setup(t, { store, converse: generator(model(answer("Eins. Zwei."), "rejected_key")) });
    const { drafts, result } = await stream("Erzähl mir etwas");
    assert.deepEqual(drafts, ["Eins."]);
    assert.ok(result instanceof ChatApiError);
    assert.equal(set.mock.callCount(), 0);
  });

  it("never takes a draft as the answer when the stream ends without a result", async (t) => {
    const draft = JSON.stringify({ event: "draft", text: "Eins." });
    const final = JSON.stringify({ event: "final", response: { conversationId: "c", type: "general", reply: "Eins." } });
    // Cut off after a draft, and in the middle of the closing line.
    for (const body of [`${draft}\n`, `${draft}\n${final.slice(0, -5)}`]) {
      t.mock.method(globalThis, "fetch", async () => new Response(body, { headers: { "Content-Type": "application/x-ndjson" } }));
      const drafts: string[] = [];
      await assert.rejects(
        sendChatMessage("Frage", null, (text) => drafts.push(text)),
        (error: unknown) => error instanceof ChatApiError && error.message === "The stream ended without a result",
      );
      assert.deepEqual(drafts, ["Eins."]);
    }
  });

  it("answers workflow turns as plain JSON, identical with and without streaming", async (t) => {
    const converse = generator(model(answer(REPLY)));
    const streamed = await setup(t, { converse });
    const plain = [];
    const results = [];
    const messages = ["Abschlag auf 90 Euro ändern", "Kundennummer 48213 PLZ 50667"];
    let id: string | null = null;
    for (const message of messages) {
      const { drafts, result, contentType } = await streamed.stream(message, id);
      assert.deepEqual([contentType, drafts], ["application/json", []]);
      assert.ok(!(result instanceof ChatApiError));
      id = result.conversationId;
      results.push(withoutId(result));
    }
    const other = await setup(t, { converse });
    id = null;
    for (const message of messages) {
      const result = await other.send(message, id);
      id = result.conversationId;
      plain.push(withoutId(result));
    }
    assert.deepEqual(results, plain);
    assert.deepEqual(results.map((result) => (result as { type?: string }).type), ["workflow_prompt", "abschlag_changed"]);

    // A general question inside a workflow is previewed without the workflow's prompt, which code appends.
    const { conversationId } = await streamed.send("Abschlag auf 95 Euro ändern");
    const { drafts, result } = await streamed.stream("Was ist eigentlich eine Wärmepumpe?", conversationId);
    assert.deepEqual(drafts, SENTENCES);
    assert.ok(!(result instanceof ChatApiError));
    assert.ok(result.reply.startsWith(`${REPLY}

`) && result.reply.includes("Kundennummer"));
  });

  it("previews document answers only with valid citations, together with their notices", async (t) => {
    const chunk: RetrievedChunk = {
      sourceId: "umzug.md",
      chunkIndex: 0,
      sourceType: "markdown",
      content: "Melden Sie Ihren Umzug zwei Wochen vorher.",
      metadata: { classification: "fictional_policy" },
      score: 1,
      textMatch: null,
      vectorMatch: null,
    };
    const NOTICE = "\n\nHinweis: Diese Antwort beruht auf fiktiven Unternehmensregeln dieses Demonstrationsprojekts.";
    const output = (text: string, citationIds = ["E1"]) => ({ outcome: "answer", citationIds, answer: text });
    const cases: [string, object, string[], string][] = [
      ["valid", output("Zwei Wochen vorher. Gern online."), [`Zwei Wochen vorher.${NOTICE}`], "knowledge"],
      ["unknown citation", output("Zwei Wochen vorher. Gern.", ["E9"]), [], "fallback"],
      ["invented inline id", output("Eins [E1]. Zwei [E7]. Drei."), [`Eins [E1].${NOTICE}`], "fallback"],
      ["asks for credentials", output("Nennen Sie Ihre Kundennummer. Danke."), [], "fallback"],
      // Out of order, nothing is previewed; the complete answer is still validated and shown.
      ["text before citations", { outcome: "answer", answer: "Eins. Zwei.", citationIds: ["E1"] }, [], "knowledge"],
    ];
    for (const [name, produced, expected, type] of cases) {
      const documents = createDocumentAnswerer({
        retrieve: async () => [chunk],
        generate: createAnswerGenerator({ gate: (_, chunks) => chunks, client: model(produced) }),
      });
      const { stream } = await setup(t, { documents });
      const { drafts, result } = await stream("Wie melde ich meinen Umzug?");
      assert.deepEqual(drafts, expected, name);
      assert.ok(!(result instanceof ChatApiError), name);
      assert.equal(result.type, type, name);
      assert.equal(result.citations?.length, type === "knowledge" ? 1 : undefined, name);
    }
  });

  it("lets the client explain rejected requests and lost sessions", async (t) => {
    const { stream } = await setup(t, { limits: { requestsPerWindow: 1 } });
    const unknown = "00000000-0000-4000-8000-000000000000";
    const lost = (await stream("Hallo", unknown)).result;
    assert.ok(!(lost instanceof ChatApiError));
    assert.deepEqual([sessionLost(unknown, lost.conversationId), lost.account], [true, { verified: false }]);
    assert.deepEqual([sessionLost(null, unknown), sessionLost(unknown, unknown)], [false, false]);

    const limited = (await stream("Hallo")).result;
    assert.ok(limited instanceof ChatApiError);
    assert.equal(limited.code, "rate_limited");
    assert.match(errorText(limited), /^Zu viele Anfragen\..*in \d+ Sekunden/);

    const texts = (["conversation_busy", "server_busy", "auth_throttled", undefined] as const).map((code) =>
      errorText(new ChatApiError("x", { ...(code ? { code } : {}), retryAfterSeconds: 600 })),
    );
    assert.match(texts[0]!, /wird noch bearbeitet/);
    assert.match(texts[1]!, /ausgelastet.*10 Minuten/);
    assert.match(texts[2]!, /Anmeldeversuche.*nichts geändert.*10 Minuten/);
    assert.match(texts[3]!, /^Es ist ein Fehler aufgetreten/);
  });
});
