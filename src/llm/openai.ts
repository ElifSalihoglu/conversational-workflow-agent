import OpenAI from "openai";
import { zodTextFormat } from "openai/helpers/zod";
import type { ParsedResponse } from "openai/resources/responses/responses";
import type { z } from "zod";

/*
 * Shared OpenAI plumbing for the two LLM components (entry router and
 * workflow interpreter): the lazily created client, the configurable model
 * and the one structured-output request both of them make. Prompts, schemas
 * and the interpretation of the result stay in the components themselves.
 */

/** Model used when `OPENAI_MODEL` is not set. */
export const DEFAULT_MODEL = "gpt-5.4-mini";

/** The model from `OPENAI_MODEL`, or the default when it is unset or blank. */
export function resolveModel(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const configured = env.OPENAI_MODEL?.trim();
  return configured ? configured : DEFAULT_MODEL;
}

let defaultClient: OpenAI | undefined;

/** Lazily created so importing a component does not require an API key. */
export function getOpenAIClient(): OpenAI {
  // Reads OPENAI_API_KEY from the environment.
  defaultClient ??= new OpenAI();
  return defaultClient;
}

export type StructuredRequest<S extends z.ZodType> = {
  readonly instructions: string;
  readonly input: string;
  /** Strict structured-output schema; the SDK validates the model output against it. */
  readonly schema: S;
  readonly name: string;
};

/**
 * Makes one structured-output request and returns the parsed response.
 * Judging the response (status, refusal, missing output) is left to the
 * caller, which owns the error class and messages for its component. A failed
 * request, or output that does not match the schema, is passed to
 * `onRequestError` and its result is thrown, so the original error stays the
 * `cause`.
 */
export async function requestStructuredOutput<S extends z.ZodType>(
  client: OpenAI,
  { instructions, input, schema, name }: StructuredRequest<S>,
  onRequestError: (cause: unknown) => Error,
): Promise<ParsedResponse<z.infer<S>>> {
  try {
    return await client.responses.parse({
      model: resolveModel(),
      reasoning: { effort: "low" },
      max_output_tokens: 1024,
      instructions,
      input,
      text: { format: zodTextFormat(schema, name) },
    });
  } catch (error) {
    throw onRequestError(error);
  }
}
