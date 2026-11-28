import { resolveModel } from "../llm/openai";
import { resolveLlmConfig } from "../llm/reliability";
import { createChatServer } from "./server";

const HOST = "127.0.0.1";
const PORT = Number(process.env.PORT ?? 3000);

// Fail fast on invalid OPENAI_* settings instead of at the first chat message.
const llmConfig = resolveLlmConfig();
console.log(JSON.stringify({ time: new Date().toISOString(), event: "server.config", model: resolveModel(), ...llmConfig }));

createChatServer().listen(PORT, HOST, () => {
  console.log(`API running at http://${HOST}:${PORT}`);
});
