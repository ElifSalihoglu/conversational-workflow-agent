/* summarizeConversation with a mocked client: what is sent, and that only a complete summary is returned. No network. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type OpenAI from "openai";
import { SummarizerError, summarizeConversation } from "./summarizer";

const INPUT = { summary: "Es ging um Solar.", messages: [{ role: "user" as const, content: "Und im Winter?" }] };

const fakeClient = (parse: (params: { input: string; text: { format: { name: string } } }) => Promise<unknown>): OpenAI =>
  ({ responses: { parse } }) as unknown as OpenAI;

describe("summarizeConversation", () => {
  it("sends the previous summary and messages and returns the new summary", async () => {
    let seen: { input: string; text: { format: { name: string } } } | undefined;
    const client = fakeClient(async (params) => {
      seen = params;
      return { status: "completed", output: [], output_parsed: { summary: "Solar, auch im Winter." } };
    });
    assert.equal(await summarizeConversation(INPUT, client), "Solar, auch im Winter.");
    assert.deepEqual(JSON.parse(seen!.input), INPUT);
    assert.equal(seen!.text.format.name, "conversation_summary");
  });

  it("never returns a partial summary from a cut-off, refused or unparsed response", async () => {
    const partial = { summary: "Solar, au" };
    const refusal = [{ type: "message", content: [{ type: "refusal", refusal: "no" }] }];
    const cases = [
      [{ status: "incomplete", output: [], output_parsed: partial }, "incomplete"],
      [{ status: "completed", output: refusal, output_parsed: null }, "refusal"],
      [{ status: "completed", output: [], output_parsed: null }, "invalid_output"],
    ] as const;
    for (const [response, category] of cases) {
      await assert.rejects(
        summarizeConversation(INPUT, fakeClient(async () => response)),
        (error: unknown) => error instanceof SummarizerError && error.category === category,
        category,
      );
    }
  });
});
