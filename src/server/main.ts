import { resolveModel } from "../llm/openai";
import { resolveLlmConfig } from "../llm/reliability";
import { resolveRagConfig } from "../rag/config";
import { createRagRuntime } from "../rag/runtime";
import { createChatServer } from "./server";

const HOST = "127.0.0.1";
const PORT = Number(process.env.PORT ?? 3000);

// Fail fast on invalid OPENAI_* settings instead of at the first chat message.
const llmConfig = resolveLlmConfig();
console.log(JSON.stringify({ time: new Date().toISOString(), event: "server.config", model: resolveModel(), ...llmConfig }));

// Same for RAG_*. Disabled by default; the database URL is never logged.
const rag = resolveRagConfig();
console.log(JSON.stringify({ time: new Date().toISOString(), event: "rag.config", enabled: rag.enabled, ...(rag.enabled ? { topK: rag.topK } : {}) }));

// No relevance gate has been evaluated yet, so enabling RAG stops the start here.
const documents = createRagRuntime(rag)?.documents;

createChatServer(documents ? { documents } : {}).listen(PORT, HOST, () => {
  console.log(`API running at http://${HOST}:${PORT}`);
});
