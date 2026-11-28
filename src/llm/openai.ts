import OpenAI from "openai";
import { zodTextFormat } from "openai/helpers/zod";
import type { ParsedResponse } from "openai/resources/responses/responses";
import type { z } from "zod";
import { elapsedMs, noopLogger, type LogFields } from "../observability/logger";
import {
  LlmCallFailure,
  callWithReliability,
  resolveLlmConfig,
  type LlmCallContext,
  type LlmErrorCategory,
  type ReliabilityDeps,
} from "./reliability";

/*
 * Shared OpenAI plumbing for the two LLM components (entry router and
 * workflow interpreter): the lazily created client, the configurable model
 * and the one structured-output request both of them make, with timeouts and
 * retries from reliability.ts. Prompts, schemas and the interpretation of the
 * result stay in the components themselves.
 */

/** Model used when `OPENAI_MODEL` is not set. */
export const DEFAULT_MODEL = "gpt-5.4-mini";

/** The model from `OPENAI_MODEL`, or the default when it is unset or blank. */
export function resolveModel(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const configured = env.OPENAI_MODEL?.trim();
  return configured ? configured : DEFAULT_MODEL;
}

let defaultClient: OpenAI | undefined;

/**
 * Lazily created so importing a component does not require an API key.
 * The SDK's own retries are off: retrying is done in reliability.ts, so the
 * two never stack.
 */
export function getOpenAIClient(): OpenAI {
  // Reads OPENAI_API_KEY from the environment.
  defaultClient ??= new OpenAI({ maxRetries: 0 });
  return defaultClient;
}

export type StructuredRequest<S extends z.ZodType> = {
  readonly instructions: string;
  readonly input: string;
  /** Strict structured-output schema; the SDK validates the model output against it. */
  readonly schema: S;
  readonly name: string;
  /** Name used in log events, for example "router". */
  readonly component?: string;
  /** Output token budget; defaults to 1024. */
  readonly maxOutputTokens?: number;
};

/**
 * Why a response that arrived is still not a usable result, or null if it is.
 * `refusal`: the model declined; `incomplete`: the response did not complete
 * (for example the token limit was reached); `invalid_output`: completed, but
 * no output that matches the schema.
 */
export function responseFailureCategory<T>(response: ParsedResponse<T>): LlmErrorCategory | null {
  if (response.status !== "completed") return "incomplete";
  if (response.output_parsed !== null && response.output_parsed !== undefined) return null;
  const refused = response.output?.some(
    (item) => item.type === "message" && item.content.some((part) => part.type === "refusal"),
  );
  return refused ? "refusal" : "invalid_output";
}

/**
 * Makes one structured-output request and returns the parsed response.
 *
 * - The request runs under `callWithReliability`: per-attempt timeout, the
 *   deadline of `call` (shared by all calls of a turn), retries of transient
 *   failures. The SDK's retries are disabled for the request.
 * - Judging a response that arrived (status, refusal, missing output) is left
 *   to the caller, which owns its error class and messages. It is logged here
 *   as a failure with its category, never as a success.
 * - A failed request is passed to `onRequestError` with its category, and the
 *   result is thrown, so the last upstream error stays the `cause`.
 * - One `llm.request` event is logged per call. Token usage is what the
 *   returned response reports; failed attempts report none.
 */
export async function requestStructuredOutput<S extends z.ZodType>(
  client: OpenAI,
  { instructions, input, schema, name, component = "llm", maxOutputTokens = 1024 }: StructuredRequest<S>,
  onRequestError: (cause: unknown, category: LlmErrorCategory) => Error,
  call: LlmCallContext = {},
  deps?: ReliabilityDeps,
): Promise<ParsedResponse<z.infer<S>>> {
  const config = resolveLlmConfig();
  const model = resolveModel();
  const log = call.log ?? noopLogger;
  const start = performance.now();
  // Every field is always logged; what a call did not observe stays null.
  const record = (level: "info" | "error", fields: LogFields) =>
    log[level]("llm.request", {
      component,
      model,
      outcome: "error",
      category: null,
      attempts: 0,
      latencyMs: elapsedMs(start),
      status: null,
      inputTokens: null,
      outputTokens: null,
      totalTokens: null,
      openaiRequestId: null,
      ...fields,
    });

  let result;
  try {
    result = await callWithReliability(
      ({ signal, timeoutMs }) =>
        client.responses.parse(
          {
            model,
            reasoning: { effort: "low" },
            max_output_tokens: maxOutputTokens,
            instructions,
            input,
            text: { format: zodTextFormat(schema, name) },
          },
          { signal, timeout: timeoutMs, maxRetries: 0 },
        ),
      { config, deadline: call.deadline, log, component, ...(deps ? { deps } : {}) },
    );
  } catch (error) {
    if (!(error instanceof LlmCallFailure)) throw error;
    record("error", { category: error.category, attempts: error.attempts, status: error.status });
    throw onRequestError(error.cause, error.category);
  }

  const response = result.value;
  const failure = responseFailureCategory(response);
  // The outcome is the semantic one: a response that is a refusal, incomplete or unusable is an error.
  record(failure === null ? "info" : "error", {
    outcome: failure === null ? "ok" : "error",
    category: failure,
    attempts: result.attempts,
    inputTokens: response.usage?.input_tokens ?? null,
    outputTokens: response.usage?.output_tokens ?? null,
    totalTokens: response.usage?.total_tokens ?? null,
    openaiRequestId: response._request_id ?? null,
  });
  // The SDK infers the parsed type from the schema the same way z.infer does; TypeScript cannot see through the generic.
  return response as unknown as ParsedResponse<z.infer<S>>;
}
