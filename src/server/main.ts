import { migrate } from "../db/migrate";
import { createPgPersistence } from "../db/persistence";
import { resolveModel } from "../llm/openai";
import { resolveLlmConfig } from "../llm/reliability";
import { describeError } from "../observability/logger";
import { readDatabaseUrl, resolveRagConfig } from "../rag/config";
import { createRagRuntime } from "../rag/runtime";
import { createPool } from "../rag/store";
import { createChatServer } from "./server";
import { createShutdown } from "./shutdown";

const HOST = "127.0.0.1";
const PORT = Number(process.env.PORT ?? 3000);

// Fail fast on invalid OPENAI_* settings instead of at the first chat message.
const llmConfig = resolveLlmConfig();
console.log(JSON.stringify({ time: new Date().toISOString(), event: "server.config", model: resolveModel(), ...llmConfig }));

// Same for RAG_*. Disabled by default; the database URL is never logged.
const rag = resolveRagConfig();
console.log(JSON.stringify({ time: new Date().toISOString(), event: "rag.config", enabled: rag.enabled, ...(rag.enabled ? { topK: rag.topK } : {}) }));

// No relevance gate has been evaluated yet, so enabling RAG stops the start here.
const ragRuntime = createRagRuntime(rag);
const documents = ragRuntime?.documents;

// With DATABASE_URL (independently of RAG_ENABLED) conversations and operations are kept in PostgreSQL;
// without it they live in memory and end with the process.
async function openPersistence() {
  if (!process.env.DATABASE_URL?.trim()) return { persistence: {}, kind: "memory", migrations: 0, close: async () => {} };
  const pool = createPool(readDatabaseUrl());
  try {
    const applied = await migrate(pool);
    return { persistence: createPgPersistence(pool), kind: "postgres", migrations: applied.length, close: () => pool.end() };
  } catch (error) {
    // Never falls back to memory: a configured database that cannot be used stops the start.
    console.error(JSON.stringify({ time: new Date().toISOString(), event: "storage.unavailable", ...describeError(error), errorCode: (error as { code?: string }).code ?? null }));
    process.exit(1);
  }
}

const { persistence, kind, migrations, close } = await openPersistence();
console.log(JSON.stringify({ time: new Date().toISOString(), event: "storage.config", persistence: kind, migrationsApplied: migrations }));

const server = createChatServer({ ...persistence, ...(documents ? { documents } : {}) });
server.listen(PORT, HOST, () => {
  console.log(`API running at http://${HOST}:${PORT}`);
});

const shutdown = createShutdown(server, [close, async () => ragRuntime?.close()]);
let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    // A second signal does not wait.
    if (stopping) process.exit(1);
    stopping = true;
    console.log(JSON.stringify({ time: new Date().toISOString(), event: "server.stopping", signal }));
    void shutdown().then((clean) => {
      console.log(JSON.stringify({ time: new Date().toISOString(), event: "server.stopped", clean }));
      process.exit(clean ? 0 : 1);
    });
  });
}
