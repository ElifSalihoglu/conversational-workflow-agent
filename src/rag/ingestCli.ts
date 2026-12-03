/*
 * `npm run rag:ingest` loads knowledge-base/ into the vector store. It calls the
 * OpenAI embedding API (paid) for new or changed text.
 * `-- --dry-run` calls no API and writes nothing; with DATABASE_URL set it
 * compares against the store, without it every chunk counts as new.
 * `-- --prune` also deletes the rows of deleted or renamed files; combine it with
 * `--dry-run` and DATABASE_URL to see which.
 */
import { fileURLToPath } from "node:url";
import { migrate } from "../db/migrate";
import { createRequestLogger, describeError } from "../observability/logger";
import { chunkDocuments } from "./chunk";
import { RagConfigError, readDatabaseUrl } from "./config";
import { createOpenAIEmbedder } from "./embeddings";
import { ingest, IngestError, PruneRefused, type IngestReport } from "./ingest";
import { loadKnowledgeBase } from "./load";
import { loadProvenance } from "./provenance";
import { createPgChunkStore, createPool } from "./store";

const ROOT = fileURLToPath(new URL("../../knowledge-base", import.meta.url));
const MANIFEST = fileURLToPath(new URL("../../knowledge-sources/manifest.json", import.meta.url));

async function main(args: readonly string[]): Promise<void> {
  const unknown = args.filter((arg) => arg !== "--dry-run" && arg !== "--prune");
  if (unknown.length > 0) throw new RagConfigError(`Unknown argument: ${unknown.join(" ")}`);
  // PowerShell can drop the "--", which hands --dry-run to npm; that must not turn into a paid run.
  const dryRun = args.includes("--dry-run") || process.env.npm_config_dry_run === "true";
  const prune = args.includes("--prune") || process.env.npm_config_prune === "true";

  const { documents, skipped } = await loadKnowledgeBase(ROOT, await loadProvenance(MANIFEST));
  const chunks = await chunkDocuments(documents);
  const skippedSourceIds = skipped.map((source) => source.sourceId);
  for (const source of skipped) console.log(`skipped ${source.sourceId}: ${source.reason}`);
  if (skipped.some(({ reason }) => reason === "malformed" || reason === "unclassified")) process.exitCode = 1;

  const online = !dryRun || Boolean(process.env.DATABASE_URL?.trim());
  const pool = online ? createPool(readDatabaseUrl()) : undefined;
  try {
    const store = pool ? createPgChunkStore(pool) : undefined;
    let report: IngestReport;
    if (dryRun) {
      const basis = store ? "compared with the database" : "no DATABASE_URL: assuming an empty store";
      console.log(`Dry run, nothing is embedded or written (${basis}).`);
      if (prune && !store) console.log("Without DATABASE_URL a dry run cannot tell what --prune would delete.");
      report = await ingest({ chunks, skippedSourceIds, prune, dryRun, ...(store ? { store } : {}) });
    } else {
      if (!process.env.OPENAI_API_KEY?.trim()) throw new RagConfigError("OPENAI_API_KEY is required");
      const embed = createOpenAIEmbedder({ log: createRequestLogger("rag-ingest") });
      await migrate(pool!);
      report = await ingest({ chunks, skippedSourceIds, prune, dryRun, store: store!, embed });
    }
    console.table(report.sources);
    for (const sourceId of report.orphaned) console.log(`kept ${sourceId}: stored, but not in the knowledge base (--prune removes it)`);
    for (const { sourceId, rows } of report.pruned) console.log(`${dryRun ? "would prune" : "pruned"} ${sourceId}: ${rows} row(s)`);
  } finally {
    await pool?.end();
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  if (error instanceof RagConfigError || error instanceof PruneRefused) console.error(error.message);
  else if (error instanceof IngestError) console.error(error.message, describeError(error.cause), describeError(error));
  else console.error("Ingestion failed", describeError(error));
  process.exitCode = 1;
});
