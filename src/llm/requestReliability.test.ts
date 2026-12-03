/*
 * requestStructuredOutput, routeMessage and interpretWorkflowTurn with a
 * mocked client: retries, error classes and cause chains, deadline sharing,
 * the semantic outcome that is logged, and log privacy. No network.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import OpenAI from "openai";
import { z } from "zod";
import { withFields, type EventLogger, type LogFields } from "../observability/logger";
import { DEFAULT_MODEL, getOpenAIClient, requestStructuredOutput } from "./openai";
import { LlmDeadlineError, type LlmCallContext, type LlmErrorCategory } from "./reliability";
import { RouterError, routeMessage } from "./router";
import { abschlagInterpreterSpec } from "../app/abschlagInterpreter";
import { WorkflowInterpreterError, interpretWorkflowTurn, type WorkflowContext } from "./workflowInterpreter";

const Schema = z.object({ answer: z.string() });

function sdkError(status: number, message = "upstream detail", headers: Record<string, string> = {}): Error {
  return OpenAI.APIError.generate(status, { error: { message } }, undefined, new Headers(headers));
}

type ParseOptions = { readonly signal?: AbortSignal; readonly timeout?: number; readonly maxRetries?: number };
type ParseFn = (params: unknown, options: ParseOptions) => Promise<unknown>;

const fakeClient = (parse: ParseFn): OpenAI => ({ responses: { parse } }) as unknown as OpenAI;

/** Answers with the given outcomes in turn (an Error is thrown, anything else is returned). */
function scripted(outcomes: readonly unknown[]) {
  const calls: { params: unknown; options: ParseOptions }[] = [];
  const client = fakeClient(async (params, options) => {
    calls.push({ params, options });
    const outcome = outcomes[Math.min(calls.length, outcomes.length) - 1];
    if (outcome instanceof Error) throw outcome;
    return outcome;
  });
  return { client, calls };
}

const completed = (parsed: unknown) => ({
  status: "completed",
  output_parsed: parsed,
  output: [],
  usage: { input_tokens: 11, output_tokens: 7, total_tokens: 18 },
  _request_id: "req_test_123",
});

type LogEvent = { level: "info" | "error"; event: string; fields: LogFields };

function recordingLog() {
  const events: LogEvent[] = [];
  const log: EventLogger = {
    info: (event, fields = {}) => events.push({ level: "info", event, fields }),
    error: (event, fields = {}) => events.push({ level: "error", event, fields }),
  };
  return { events, log };
}

async function withEnv(vars: Record<string, string | undefined>, body: () => Promise<void> | void): Promise<void> {
  const saved = Object.fromEntries(Object.keys(vars).map((key) => [key, process.env[key]]));
  const apply = (values: Record<string, string | undefined>) => {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  apply(vars);
  try {
    await body();
  } finally {
    apply(saved);
  }
}

const fastRetries = { sleep: async () => {}, random: () => 0 };

/** The caller's error factory, remembering what it was given. */
function factory() {
  const seen: { cause: unknown; category: LlmErrorCategory }[] = [];
  return {
    seen,
    make: (cause: unknown, category: LlmErrorCategory) => {
      seen.push({ cause, category });
      return new Error("caller error", { cause });
    },
  };
}

const request = { instructions: "INSTRUCTIONS-TEXT", input: "INPUT-TEXT", schema: Schema, name: "test", component: "router" };

describe("no stacked retries", () => {
  it("disables the SDK's retries on the default client and on every request", async () => {
    await withEnv({ OPENAI_API_KEY: "test-key-not-used" }, () => {
      assert.equal(getOpenAIClient().maxRetries, 0);
    });
    const { client, calls } = scripted([completed({ answer: "x" })]);
    await requestStructuredOutput(client, request, factory().make);
    const options = calls[0]?.options;
    assert.equal(options?.maxRetries, 0);
    assert.equal(typeof options?.timeout, "number");
    assert.ok(options?.signal instanceof AbortSignal);
  });
});

describe("requestStructuredOutput: retries and logging", () => {
  it("retries a transient failure, logging the retry and one successful call with token usage", async () => {
    const { client, calls } = scripted([sdkError(503), completed({ answer: "ok" })]);
    const { events, log } = recordingLog();
    const response = await requestStructuredOutput(client, request, factory().make, { log }, fastRetries);
    assert.deepEqual(response.output_parsed, { answer: "ok" });
    assert.equal(calls.length, 2);
    assert.deepEqual(
      events.map((e) => e.event),
      ["llm.retry", "llm.request"],
    );
    assert.deepEqual(events[1], {
      level: "info",
      event: "llm.request",
      fields: {
        component: "router",
        model: DEFAULT_MODEL,
        outcome: "ok",
        category: null,
        attempts: 2,
        latencyMs: events[1]?.fields.latencyMs ?? -1,
        status: null,
        inputTokens: 11,
        outputTokens: 7,
        totalTokens: 18,
        openaiRequestId: "req_test_123",
      },
    });
  });

  it("reports unavailable token usage as null", async () => {
    const { client } = scripted([{ status: "completed", output_parsed: { answer: "x" }, output: [] }]);
    const { events, log } = recordingLog();
    await requestStructuredOutput(client, request, factory().make, { log });
    assert.equal(events[0]?.fields.inputTokens, null);
    assert.equal(events[0]?.fields.totalTokens, null);
    assert.equal(events[0]?.fields.openaiRequestId, null);
  });

  it("after exhausting the attempts throws the caller's error: category, last upstream error as cause", async () => {
    const errors = [sdkError(503), sdkError(502), sdkError(500)];
    const { client, calls } = scripted(errors);
    const { events, log } = recordingLog();
    const caller = factory();
    await assert.rejects(requestStructuredOutput(client, request, caller.make, { log }, fastRetries), (error: unknown) => {
      assert.ok(error instanceof Error && error.message === "caller error");
      assert.equal(error.cause, errors[2]);
      return true;
    });
    assert.equal(calls.length, 3);
    assert.deepEqual(caller.seen.map((s) => s.category), ["server"]);
    const final = events.at(-1);
    assert.equal(final?.level, "error");
    assert.equal(final?.event, "llm.request");
    assert.equal(final?.fields.outcome, "error");
    assert.equal(final?.fields.category, "server");
    assert.equal(final?.fields.attempts, 3);
    assert.equal(final?.fields.status, 500);
    assert.equal(final?.fields.totalTokens, null);
    assert.equal(events.filter((e) => e.event === "llm.retry").length, 2);
  });

  it("does not retry authentication, quota, configuration or parsing failures", async () => {
    const cases: [string, Error, LlmErrorCategory][] = [
      ["401", sdkError(401, "x", { "x-should-retry": "true" }), "authentication"],
      ["quota", OpenAI.APIError.generate(429, { error: { message: "x", code: "insufficient_quota" } }, undefined, new Headers({ "retry-after-ms": "1" })), "quota"],
      ["404", sdkError(404), "configuration"],
      ["unparsable output", new SyntaxError("Unexpected end of JSON input"), "invalid_output"],
      ["schema mismatch", Object.assign(new Error("bad"), { name: "ZodError" }), "invalid_output"],
    ];
    for (const [name, error, category] of cases) {
      const { client, calls } = scripted([error]);
      const caller = factory();
      const { events, log } = recordingLog();
      await assert.rejects(requestStructuredOutput(client, request, caller.make, { log }, fastRetries), () => true, name);
      assert.equal(calls.length, 1, name);
      assert.equal(caller.seen[0]?.category, category, name);
      assert.equal(events.at(-1)?.fields.category, category, name);
      assert.equal(events.at(-1)?.level, "error", name);
      assert.equal(events.filter((e) => e.event === "llm.retry").length, 0, name);
    }
  });
});

describe("requestStructuredOutput: the logged outcome is the semantic one", () => {
  const cases: [string, unknown, LlmErrorCategory][] = [
    ["incomplete response", { status: "incomplete", output_parsed: null, output: [] }, "incomplete"],
    ["failed response", { status: "failed", output_parsed: null, output: [] }, "incomplete"],
    [
      "refusal",
      { status: "completed", output_parsed: null, output: [{ type: "message", content: [{ type: "refusal", refusal: "no" }] }] },
      "refusal",
    ],
    ["no structured output", { status: "completed", output_parsed: null, output: [] }, "invalid_output"],
  ];
  for (const [name, response, category] of cases) {
    it(`${name} is logged as an error with category ${category}, not as a success`, async () => {
      const { client, calls } = scripted([response]);
      const { events, log } = recordingLog();
      const result = await requestStructuredOutput(client, request, factory().make, { log });
      assert.equal(result, response, "the caller still receives the response and decides");
      assert.equal(calls.length, 1, "not retried");
      assert.equal(events.length, 1);
      assert.equal(events[0]?.level, "error");
      assert.equal(events[0]?.fields.outcome, "error");
      assert.equal(events[0]?.fields.category, category);
      assert.ok(!events.some((e) => e.fields.outcome === "ok"));
    });
  }
});

describe("components keep their errors and record the category", () => {
  const CONTEXT: WorkflowContext = {
    workflow: "CHANGE_ABSCHLAG",
    awaiting: "kundennummer",
    executionOnHold: false,
    requestedAmount: 90,
    collected: [],
    authenticated: false,
    recentConversation: [],
  };
  const route = (client: OpenAI, call?: LlmCallContext) => routeMessage("Hallo Welt", client, call);
  const interpret = (client: OpenAI, call?: LlmCallContext) => interpretWorkflowTurn("Hallo Welt", CONTEXT, abschlagInterpreterSpec, client, call);

  it("RouterError and WorkflowInterpreterError keep message, class and the upstream error as cause", async () => {
    await withEnv({ OPENAI_MAX_ATTEMPTS: "1" }, async () => {
      const upstream = sdkError(503);
      await assert.rejects(route(scripted([upstream]).client), (error: unknown) => {
        assert.ok(error instanceof RouterError);
        assert.equal(error.name, "RouterError");
        assert.equal(error.message, "Routing request failed");
        assert.equal(error.cause, upstream);
        assert.equal(error.category, "server");
        return true;
      });
      await assert.rejects(interpret(scripted([upstream]).client), (error: unknown) => {
        assert.ok(error instanceof WorkflowInterpreterError);
        assert.equal(error.name, "WorkflowInterpreterError");
        assert.equal(error.message, "Interpretation request failed");
        assert.equal(error.cause, upstream);
        assert.equal(error.category, "server");
        return true;
      });
    });
  });

  it("response problems keep their messages and carry the category", async () => {
    const incomplete = { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [] };
    const refusal = {
      status: "completed",
      output_parsed: null,
      output: [{ type: "message", content: [{ type: "refusal", refusal: "no" }] }],
    };
    const invalid = { status: "completed", output_parsed: null, output: [] };
    await assert.rejects(
      route(scripted([incomplete]).client),
      (e: unknown) => e instanceof RouterError && e.message === "Unexpected response status: incomplete (max_output_tokens)" && e.category === "incomplete",
    );
    await assert.rejects(route(scripted([refusal]).client), (e: unknown) => e instanceof RouterError && e.message === "Response contained no routing decision" && e.category === "refusal");
    await assert.rejects(route(scripted([invalid]).client), (e: unknown) => e instanceof RouterError && e.message === "Response contained no routing decision" && e.category === "invalid_output");
    // A status without details is reported as such.
    await assert.rejects(route(scripted([{ status: "failed" }]).client), (e: unknown) => e instanceof RouterError && e.message === "Unexpected response status: failed (unknown)" && e.category === "incomplete");
    for (const [response, category] of [
      [incomplete, "incomplete"],
      [refusal, "refusal"],
      [invalid, "invalid_output"],
    ] as const) {
      await assert.rejects(
        interpret(scripted([response]).client),
        (e: unknown) => e instanceof WorkflowInterpreterError && e.message === "Interpretation returned no usable output" && e.category === category,
        category,
      );
    }
  });

  it("an already expired turn deadline fails before any request is made", async () => {
    const { client, calls } = scripted([completed({})]);
    await assert.rejects(route(client, { deadline: performance.now() - 1 }), (error: unknown) => {
      assert.ok(error instanceof RouterError);
      assert.equal(error.message, "Routing request failed");
      assert.equal(error.category, "timeout");
      assert.ok(error.cause instanceof LlmDeadlineError);
      return true;
    });
    assert.equal(calls.length, 0);
  });

  it("router and interpreter share one deadline: the second call gets only what is left", async () => {
    const never = fakeClient(() => new Promise<never>(() => {}));
    const second = scripted([completed({})]);
    const call: LlmCallContext = { deadline: performance.now() + 80 };
    const started = performance.now();
    await assert.rejects(route(never, call), (e: unknown) => e instanceof RouterError && e.category === "timeout");
    assert.ok(performance.now() - started < 1500, "the router call ended at the shared deadline, not at its own timeout");
    // Timers can fire a fraction of a millisecond early; make sure the deadline has really passed.
    while (performance.now() < (call.deadline ?? 0)) await new Promise((resolve) => setTimeout(resolve, 1));
    await assert.rejects(interpret(second.client, call), (e: unknown) => e instanceof WorkflowInterpreterError && e.category === "timeout");
    assert.equal(second.calls.length, 0, "no request once the turn's budget is spent");
  });

  it("cancels the in-flight request at the deadline", async () => {
    let aborted = false;
    const client = fakeClient(
      (_params, options) =>
        new Promise<never>((_, reject) => {
          options.signal?.addEventListener("abort", () => {
            aborted = true;
            reject(new OpenAI.APIUserAbortError());
          });
        }),
    );
    await assert.rejects(route(client, { deadline: performance.now() + 50 }), (e: unknown) => e instanceof RouterError && e.category === "timeout");
    assert.ok(aborted);
  });
});

describe("LLM log events", () => {
  const SECRET_INPUT = "Meine Kundennummer 48213 und PLZ 50667 sind geheim";
  const SECRET_ERROR = "Incorrect API key provided: sk-test-secret";
  const ALLOWED = new Set([
    "component", "model", "outcome", "category", "attempts", "latencyMs", "status",
    "inputTokens", "outputTokens", "totalTokens", "openaiRequestId",
    "attempt", "delayMs", "attemptLatencyMs", "retryAfterMs",
  ]);

  it("contain only whitelisted primitive fields and never message text, prompts or error messages", async () => {
    const { events, log } = recordingLog();
    const failing = scripted([sdkError(429, SECRET_ERROR, { "retry-after-ms": "5" }), sdkError(401, SECRET_ERROR)]);
    await assert.rejects(
      requestStructuredOutput(failing.client, { ...request, input: SECRET_INPUT }, factory().make, { log }, fastRetries),
    );
    const ok = scripted([completed({ answer: SECRET_INPUT })]);
    await requestStructuredOutput(ok.client, { ...request, input: SECRET_INPUT }, factory().make, { log });
    assert.ok(events.length >= 3);
    for (const { fields } of events) {
      for (const [key, value] of Object.entries(fields)) {
        assert.ok(ALLOWED.has(key), `unexpected log field ${key}`);
        assert.ok(value === null || ["string", "number", "boolean"].includes(typeof value), `${key} is not a primitive`);
      }
    }
    const text = JSON.stringify(events);
    for (const leak of [SECRET_INPUT, "48213", "50667", SECRET_ERROR, "sk-test", "INSTRUCTIONS-TEXT", "INPUT-TEXT", "upstream detail"]) {
      assert.ok(!text.includes(leak), `log must not contain ${leak}`);
    }
  });

  it("carry the request correlation of the logger they are given", async () => {
    const { events, log } = recordingLog();
    const correlated = withFields(log, { requestId: "req-1", conversationId: "conv-1", operationId: "op-1" });
    const { client } = scripted([sdkError(503), completed({ answer: "x" })]);
    await requestStructuredOutput(client, request, factory().make, { log: correlated }, fastRetries);
    assert.deepEqual(events.map((e) => e.event), ["llm.retry", "llm.request"]);
    for (const { fields } of events) {
      assert.equal(fields.requestId, "req-1");
      assert.equal(fields.conversationId, "conv-1");
      assert.equal(fields.operationId, "op-1");
    }
  });
});
