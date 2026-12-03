/*
 * LLM_MODE: `live` (the default for `npm start`) uses the OpenAI components.
 * `demo` replaces them, so nothing is sent to OpenAI and nothing is billed: a
 * phrase-based router starts the two workflows, which are deterministic anyway,
 * and there is no interpreter, general conversation or summarizer.
 */
import { isChangeRequest } from "../app/conversationGuard";
import { LlmConfigError } from "../llm/reliability";
import type { Router } from "../llm/router";
import type { ChatServerDependencies } from "./server";

export type LlmMode = "live" | "demo";

export function resolveLlmMode(env: Readonly<Record<string, string | undefined>> = process.env): LlmMode {
  const mode = env.LLM_MODE?.trim();
  if (!mode) return "live";
  if (mode === "demo") return "demo";
  if (mode !== "live") throw new LlmConfigError(`LLM_MODE must be "live" or "demo", got "${mode}"`);
  if (!env.OPENAI_API_KEY?.trim()) throw new LlmConfigError("LLM_MODE=live requires OPENAI_API_KEY");
  return "live";
}

const CALLBACK_REQUEST = /rückruf|zurückrufen|rufen sie mich/i;

export const demoRouter: Router = async (message) => {
  if (isChangeRequest(message)) return { intent: "CHANGE_ABSCHLAG", requestedAmount: null };
  if (CALLBACK_REQUEST.test(message)) return { intent: "SCHEDULE_CALLBACK" };
  return { intent: "UNSUPPORTED" };
};

export const DEMO_DEPENDENCIES: ChatServerDependencies = {
  route: demoRouter,
  interpret: null,
  converse: null,
  summarize: null,
};
