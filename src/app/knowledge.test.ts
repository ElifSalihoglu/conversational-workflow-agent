/*
 * Document knowledge in the chat: routing, workflow isolation, citations,
 * disabled RAG and failures. The real retriever, generator and knowledge
 * service run; only the database, the embedder, the model and the gate are fakes.
 */
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { describe, it, mock } from "node:test";
import type OpenAI from "openai";
import { IDLE } from "../conversation/state";
import { FAQ } from "../data/faq";
import { createTurnContext, llmErrorCategory } from "../llm/reliability";
import { toRouteDecision, type RouteDecision } from "../llm/router";
import { buildInstructions, toWorkflowInterpretation, type WorkflowInterpretation } from "../llm/workflowInterpreter";
import { noopLogger } from "../observability/logger";
import { RagConfigError } from "../rag/config";
import { EmbeddingError } from "../rag/embeddings";
import { vector } from "../rag/fakes";
import {
  createAnswerGenerator,
  GENERATION_UNAVAILABLE_REPLY,
  INSUFFICIENT_EVIDENCE_REPLY,
  type RelevanceGate,
} from "../rag/generate";
import { createRetriever } from "../rag/retrieve";
import { createDocumentAnswerer, createRagRuntime } from "../rag/runtime";
import type { ChunkSearch, SearchHit } from "../rag/store";
import { createChatServer } from "../server/server";
import { abschlagInterpreterSpec } from "./abschlagInterpreter";
import { FAQ_FALLBACK_MESSAGE, handleChatMessage } from "./chat";
import { createConversation, type ConversationOptions } from "./testing/conversation";
import { WORKFLOW_MESSAGES } from "./workflowMessages";

const QUESTION = "Wie melde ich einen Umzug?";
const ANSWER = "Melden Sie den Umzug zwei Wochen vorher.";
const CITATION = { id: "E1", sourceId: "umzug.md", sourceType: "markdown", chunkIndex: 1, section: "Umzug" } as const;
const HIT: SearchHit = {
  sourceId: "umzug.md",
  chunkIndex: 1,
  sourceType: "markdown",
  content: "Bitte melden Sie Ihren Umzug zwei Wochen vorher.",
  metadata: { section: "Umzug" },
  score: 1,
};

type Fakes = {
  embed?: () => Promise<number[][]>;
  search?: () => Promise<SearchHit[]>;
  gate?: RelevanceGate;
  model?: () => unknown;
};

const modelAnswer = (answer: string) => () => ({
  status: "completed",
  output: [],
  output_parsed: { outcome: "answer", answer, citationIds: ["E1"] },
});

const upstream = (status: number, code?: string) => () => {
  throw Object.assign(new Error("upstream detail"), { status, code });
};

function documentsWith({ embed, search, gate, model = modelAnswer(ANSWER) }: Fakes = {}) {
  const questions: { text: string; deadline: number | undefined }[] = [];
  const modelInputs: string[] = [];
  const hits = search ?? (async () => [HIT]);
  const chunkSearch: ChunkSearch = { searchText: hits, searchVector: hits };
  const client = {
    responses: {
      parse: async (body: { input: string }) => {
        modelInputs.push(body.input);
        return model();
      },
    },
  } as unknown as OpenAI;
  const answer = createDocumentAnswerer({
    retrieve: createRetriever({ search: chunkSearch, embed: embed ?? (async () => [vector(1)]) }),
    generate: createAnswerGenerator({ gate: gate ?? ((_, chunks) => chunks), client, deps: { sleep: async () => {} } }),
  });
  const documents: typeof answer = (question, options) => {
    questions.push({ text: question, deadline: options?.call?.deadline });
    return answer(question, options);
  };
  return { documents, questions, modelInputs };
}

const documentRoute: RouteDecision = { intent: "DOCUMENT_QUESTION" };

/** The first message starts the Abschlag workflow; every later router call is a document question. */
const route: NonNullable<ConversationOptions["route"]> = async (message) =>
  message.includes("ändern") ? { intent: "CHANGE_ABSCHLAG", requestedAmount: 90 } : documentRoute;

const interpretAs = (interpretation: WorkflowInterpretation) => async () => interpretation;

const START = "Ich möchte meinen Abschlag auf 90 Euro ändern.";

describe("routing contracts", () => {
  it("distinguish document questions from approved FAQs and general conversation", () => {
    assert.deepEqual(toRouteDecision({ intent: "DOCUMENT_QUESTION", faqId: "abschlag-calculation", requestedAmount: 5 }), {
      intent: "DOCUMENT_QUESTION",
    });
    const output = { kind: "DOCUMENT_QUESTION", faqId: null, requestedAmount: 14, kundennummer: null, plz: null } as const;
    assert.deepEqual(toWorkflowInterpretation(output, abschlagInterpreterSpec), { kind: "DOCUMENT_QUESTION" });
    assert.match(buildInstructions(abschlagInterpreterSpec), /- DOCUMENT_QUESTION:/);
  });
});

describe("document questions while idle", () => {
  it("answers with citations within the turn's deadline", async () => {
    const rag = documentsWith();
    const llm = createTurnContext(noopLogger);
    const turn = await handleChatMessage(QUESTION, IDLE, {
      ...createConversation().deps,
      route: async () => documentRoute,
      documents: rag.documents,
      llm,
    });
    assert.deepEqual(turn, { response: { type: "knowledge", reply: ANSWER, citations: [CITATION] }, state: IDLE });
    assert.equal(rag.questions[0]!.deadline, llm.deadline);
    assert.ok(llm.deadline !== undefined);
  });

  it("keeps approved FAQ answers verbatim and does not consult documents", async () => {
    const rag = documentsWith();
    const run = await createConversation({
      route: async () => ({ intent: "FAQ", faqId: "abschlag-calculation" }),
      documents: rag.documents,
    }).run(["Woraus ergibt sich mein Abschlag?"]);
    assert.deepEqual(run.last.response, {
      type: "faq",
      reply: FAQ["abschlag-calculation"].answer,
      faqId: "abschlag-calculation",
    });
    assert.deepEqual(rag.questions, []);
  });

  it("clarifies a question mixed with a change request", async () => {
    const rag = documentsWith();
    const run = await createConversation({ route: async () => documentRoute, documents: rag.documents }).run([
      "Wie läuft ein Umzug und ändere meinen Abschlag auf 10 Euro.",
    ]);
    assert.equal(run.last.response.reply, WORKFLOW_MESSAGES.mixedIntentIdle);
    assert.deepEqual(rag.questions, []);
  });

  it("gives the unchanged fallback while RAG is disabled", async () => {
    const run = await createConversation({ route: async () => documentRoute }).run([QUESTION]);
    assert.deepEqual(run.last, { response: { type: "fallback", reply: FAQ_FALLBACK_MESSAGE }, state: IDLE });
  });
});

describe("document questions during a workflow", () => {
  const run = (options: ConversationOptions, messages: string[]) =>
    createConversation({ route, interpret: interpretAs({ kind: "DOCUMENT_QUESTION" }), ...options }).run(messages);

  it("answers, repeats the pending prompt and leaves the workflow untouched", async () => {
    const rag = documentsWith();
    const conversation = await run({ documents: rag.documents }, [START, "48213"]);
    const before = conversation.state;
    const prompt = await conversation.say("Wie melde ich einen Umzug in 14 Tagen für 48213?");

    assert.equal(prompt.response.type, "knowledge");
    assert.ok(prompt.response.reply.startsWith(`${ANSWER}\n\n`));
    assert.ok(prompt.response.reply.endsWith(WORKFLOW_MESSAGES.resume.plz));
    assert.deepEqual(prompt.response.type === "knowledge" && prompt.response.citations, [CITATION]);
    assert.deepEqual(prompt.state, before);
    assert.deepEqual(conversation.serviceCalls, []);
    // The collected Kundennummer leaves the process neither in the search nor in the model input.
    assert.doesNotMatch(rag.modelInputs.join(), /48213/);
    assert.doesNotMatch(conversation.logText, /48213|Umzug/);
  });

  it("asks to separate a question from explicit values, applying neither", async () => {
    const rag = documentsWith();
    const conversation = await run({ documents: rag.documents }, [START]);
    const before = conversation.state;
    const turn = await conversation.say("Wie läuft ein Umzug, wenn meine Kundennummer 48213 ist?");
    assert.equal(turn.response.type, "clarification");
    assert.deepEqual(turn.state, before);
    assert.deepEqual(rag.questions, []);
  });

  it("behaves like an unsupported question while RAG is disabled", async () => {
    const conversation = await run({}, [START]);
    const before = conversation.state;
    const turn = await conversation.say(QUESTION);
    assert.deepEqual(turn.response, {
      type: "fallback",
      reply: `${WORKFLOW_MESSAGES.notInFaq}\n\n${WORKFLOW_MESSAGES.resume.kundennummer}`,
    });
    assert.deepEqual(turn.state, before);
  });

  it("keeps state and prompt when document answering fails", async () => {
    const rag = documentsWith({ search: async () => Promise.reject(new Error("connection refused")) });
    const conversation = await run({ documents: rag.documents }, [START]);
    const before = conversation.state;
    const turn = await conversation.say(QUESTION);
    assert.equal(turn.response.reply, `${GENERATION_UNAVAILABLE_REPLY}\n\n${WORKFLOW_MESSAGES.resume.kundennummer}`);
    assert.deepEqual(turn.state, before);
  });
});

describe("document answering failures", () => {
  const ask = async (fakes: Fakes) => {
    const conversation = createConversation({ route: async () => documentRoute, documents: documentsWith(fakes).documents });
    return (await conversation.say(QUESTION)).response;
  };

  it("answers recoverable failures with a fixed fallback", async () => {
    const reject = (error: unknown) => async () => Promise.reject(error);
    const cases: [string, Fakes, string][] = [
      ["database", { search: reject(new Error("connection refused")) }, GENERATION_UNAVAILABLE_REPLY],
      ["embedding timeout", { embed: reject(new EmbeddingError("x", { category: "timeout" })) }, GENERATION_UNAVAILABLE_REPLY],
      ["unusable embedding", { embed: async () => [[1]] }, GENERATION_UNAVAILABLE_REPLY],
      ["gate", { gate: () => Promise.reject(new Error("gate bug")) }, GENERATION_UNAVAILABLE_REPLY],
      ["gate rejects all", { gate: () => [] }, INSUFFICIENT_EVIDENCE_REPLY],
      ["generation outage", { model: upstream(500) }, GENERATION_UNAVAILABLE_REPLY],
      ["credential request", { model: modelAnswer("Bitte nennen Sie Ihre Kundennummer.") }, GENERATION_UNAVAILABLE_REPLY],
    ];
    for (const [name, fakes, reply] of cases) assert.deepEqual(await ask(fakes), { type: "fallback", reply }, name);
  });

  it("keeps authentication and quota failures loud, at every stage", async () => {
    const reject = (category: "authentication" | "quota") => async () =>
      Promise.reject(new EmbeddingError("x", { category }));
    const cases: [string, Fakes, string][] = [
      ["embedding key", { embed: reject("authentication") }, "authentication"],
      ["embedding quota", { embed: reject("quota") }, "quota"],
      ["gate key", { gate: async () => upstream(401)() }, "authentication"],
      ["generation key", { model: upstream(401) }, "authentication"],
      ["generation quota", { model: upstream(429, "insufficient_quota") }, "quota"],
    ];
    for (const [name, fakes, category] of cases) {
      await assert.rejects(ask(fakes), (error) => llmErrorCategory(error) === category, name);
    }
  });

  it("gives up at the turn deadline even if the database never answers", async () => {
    const conversation = createConversation();
    const turn = await handleChatMessage(QUESTION, IDLE, {
      ...conversation.deps,
      route: async () => documentRoute,
      documents: documentsWith({ search: () => new Promise<never>(() => {}) }).documents,
      llm: { deadline: performance.now() + 30 },
    });
    assert.equal(turn.response.reply, GENERATION_UNAVAILABLE_REPLY);
  });
});

describe("RAG runtime", () => {
  const enabled = { enabled: true, databaseUrl: "postgresql://rag:x@127.0.0.1:1/rag", topK: 5 } as const;

  it("is absent while disabled and refuses to start without a relevance gate", async () => {
    assert.equal(createRagRuntime({ enabled: false }), undefined);
    assert.throws(() => createRagRuntime(enabled), RagConfigError);
    // With a gate it composes; the pool connects only when first used.
    await createRagRuntime(enabled, { gate: () => [] })!.close();
  });
});

describe("chat API", () => {
  it("returns citations, and reports operator failures as an error", async () => {
    mock.method(console, "log", () => {});
    mock.method(console, "error", () => {});
    let fakes: Fakes = {};
    const server = createChatServer({
      route: async () => documentRoute,
      interpret: null,
      converse: null,
      documents: (question, options) => documentsWith(fakes).documents(question, options),
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const send = () =>
      fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: QUESTION }),
      });
    try {
      const ok = (await (await send()).json()) as Record<string, unknown>;
      assert.deepEqual([ok.type, ok.reply, ok.citations], ["knowledge", ANSWER, [CITATION]]);
      fakes = { model: upstream(401) };
      const failed = await send();
      assert.equal(failed.status, 500);
      assert.doesNotMatch(await failed.text(), /upstream detail/);
    } finally {
      server.close();
      mock.restoreAll();
    }
  });
});
