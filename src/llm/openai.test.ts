import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type OpenAI from "openai";
import { z } from "zod";
import { DEFAULT_MODEL, getOpenAIClient, requestStructuredOutput, resolveModel } from "./openai";
import { RouterError, routeMessage } from "./router";
import { WorkflowInterpreterError, interpretWorkflowTurn, type WorkflowContext } from "./workflowInterpreter";

type ParseParams = {
  readonly model: string;
  readonly reasoning: unknown;
  readonly max_output_tokens: number;
  readonly instructions: string;
  readonly input: string;
  readonly text: { readonly format: { readonly type: string; readonly name: string } };
};

/** A client whose `responses.parse` is the given function; no network involved. */
const fakeClient = (parse: (params: ParseParams) => Promise<unknown>): OpenAI =>
  ({ responses: { parse } }) as unknown as OpenAI;

/** Runs `body` with environment variables set (undefined deletes), then restores them. */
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

const Schema = z.object({ answer: z.string() });

describe("resolveModel", () => {
  it("defaults to the existing model", () => {
    assert.equal(DEFAULT_MODEL, "gpt-5.4-mini");
    assert.equal(resolveModel({}), DEFAULT_MODEL);
  });

  it("treats an empty or blank OPENAI_MODEL as unset", () => {
    assert.equal(resolveModel({ OPENAI_MODEL: "" }), DEFAULT_MODEL);
    assert.equal(resolveModel({ OPENAI_MODEL: "   " }), DEFAULT_MODEL);
  });

  it("uses OPENAI_MODEL when set, without surrounding whitespace", () => {
    assert.equal(resolveModel({ OPENAI_MODEL: "custom-model" }), "custom-model");
    assert.equal(resolveModel({ OPENAI_MODEL: "  custom-model\n" }), "custom-model");
  });

  it("reads the process environment by default", async () => {
    await withEnv({ OPENAI_MODEL: "from-process-env" }, () => assert.equal(resolveModel(), "from-process-env"));
    await withEnv({ OPENAI_MODEL: undefined }, () => assert.equal(resolveModel(), DEFAULT_MODEL));
  });
});

describe("getOpenAIClient", () => {
  it("creates the client lazily, once", async () => {
    await withEnv({ OPENAI_API_KEY: "test-key-not-used" }, () => {
      assert.equal(getOpenAIClient(), getOpenAIClient());
    });
  });
});

describe("requestStructuredOutput", () => {
  it("sends the unchanged request parameters with the default model and returns the response as is", async () => {
    const response = { status: "completed", output_parsed: { answer: "ok" } };
    let seen: ParseParams | undefined;
    const client = fakeClient(async (params) => {
      seen = params;
      return response;
    });
    await withEnv({ OPENAI_MODEL: undefined }, async () => {
      const result = await requestStructuredOutput(
        client,
        { instructions: "INSTRUCTIONS", input: "INPUT", schema: Schema, name: "test_schema" },
        () => new Error("unused"),
      );
      assert.equal(result, response);
    });
    assert.ok(seen);
    assert.equal(seen.model, DEFAULT_MODEL);
    assert.deepEqual(seen.reasoning, { effort: "low" });
    assert.equal(seen.max_output_tokens, 1024);
    assert.equal(seen.instructions, "INSTRUCTIONS");
    assert.equal(seen.input, "INPUT");
    assert.equal(seen.text.format.type, "json_schema");
    assert.equal(seen.text.format.name, "test_schema");
  });

  it("uses OPENAI_MODEL at call time", async () => {
    let model: string | undefined;
    const client = fakeClient(async (params) => {
      model = params.model;
      return {};
    });
    await withEnv({ OPENAI_MODEL: "custom-model" }, async () => {
      await requestStructuredOutput(client, { instructions: "i", input: "x", schema: Schema, name: "n" }, () => new Error());
    });
    assert.equal(model, "custom-model");
  });

  it("throws the caller's error with the original error as cause", async () => {
    class CallerError extends Error {}
    const upstream = new Error("upstream failure");
    const client = fakeClient(async () => {
      throw upstream;
    });
    await assert.rejects(
      requestStructuredOutput(
        client,
        { instructions: "i", input: "x", schema: Schema, name: "n" },
        (cause) => new CallerError("Caller message", { cause }),
      ),
      (error: unknown) =>
        error instanceof CallerError && error.message === "Caller message" && error.cause === upstream,
    );
  });
});

describe("router error handling is preserved", () => {
  const route = (parse: (params: ParseParams) => Promise<unknown>) => routeMessage("Hallo Welt", fakeClient(parse));

  it("wraps a failed request in a RouterError with the original cause", async () => {
    const upstream = new Error("api down");
    await assert.rejects(
      route(async () => {
        throw upstream;
      }),
      (error: unknown) =>
        error instanceof RouterError &&
        error.name === "RouterError" &&
        error.message === "Routing request failed" &&
        error.cause === upstream,
    );
  });

  it("reports an incomplete response with its reason", async () => {
    await assert.rejects(
      route(async () => ({ status: "incomplete", incomplete_details: { reason: "max_output_tokens" } })),
      (error: unknown) =>
        error instanceof RouterError && error.message === "Unexpected response status: incomplete (max_output_tokens)",
    );
    await assert.rejects(
      route(async () => ({ status: "failed" })),
      (error: unknown) => error instanceof RouterError && error.message === "Unexpected response status: failed (unknown)",
    );
  });

  it("rejects a response without a parsed decision", async () => {
    await assert.rejects(
      route(async () => ({ status: "completed", output_parsed: null })),
      (error: unknown) => error instanceof RouterError && error.message === "Response contained no routing decision",
    );
  });

  it("returns the normalised decision and sends the router schema", async () => {
    let format: ParseParams["text"]["format"] | undefined;
    const decision = await route(async (params) => {
      format = params.text.format;
      return {
        status: "completed",
        output_parsed: { intent: "FAQ", faqId: "abschlag-effective-date", requestedAmount: null },
      };
    });
    assert.deepEqual(decision, { intent: "FAQ", faqId: "abschlag-effective-date" });
    assert.equal(format?.name, "route_decision");
  });
});

describe("workflow interpreter error handling is preserved", () => {
  const context: WorkflowContext = {
    workflow: "CHANGE_ABSCHLAG",
    awaiting: "kundennummer",
    executionOnHold: false,
    requestedAmount: 90,
    collected: [],
    authenticated: false,
    recentConversation: [],
  };
  const interpret = (parse: (params: ParseParams) => Promise<unknown>) =>
    interpretWorkflowTurn("Hallo Welt", context, fakeClient(parse));

  it("wraps a failed request in a WorkflowInterpreterError with the original cause", async () => {
    const upstream = new Error("api down");
    await assert.rejects(
      interpret(async () => {
        throw upstream;
      }),
      (error: unknown) =>
        error instanceof WorkflowInterpreterError &&
        error.name === "WorkflowInterpreterError" &&
        error.message === "Interpretation request failed" &&
        error.cause === upstream,
    );
  });

  it("rejects an incomplete response and a response without parsed output", async () => {
    for (const response of [{ status: "incomplete" }, { status: "completed", output_parsed: null }]) {
      await assert.rejects(
        interpret(async () => response),
        (error: unknown) =>
          error instanceof WorkflowInterpreterError && error.message === "Interpretation returned no usable output",
      );
    }
  });

  it("sends the context and message as JSON with the interpreter schema", async () => {
    let seen: ParseParams | undefined;
    const interpretation = await interpret(async (params) => {
      seen = params;
      return {
        status: "completed",
        output_parsed: { kind: "CANCEL", faqId: null, requestedAmount: null, kundennummer: null, plz: null },
      };
    });
    assert.deepEqual(interpretation, { kind: "CANCEL" });
    assert.deepEqual(JSON.parse(seen?.input ?? "null"), { context, message: "Hallo Welt" });
    assert.equal(seen?.text.format.name, "workflow_interpretation");
  });
});
