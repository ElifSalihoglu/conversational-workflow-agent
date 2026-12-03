/*
 * Integration tests against a real PostgreSQL + pgvector (`npm run test:rag`).
 * Not part of `npm test`. Needs RAG_TEST_DATABASE_URL; everything happens in a
 * temporary schema that is dropped afterwards. No OpenAI calls.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { chunkDocuments } from "./chunk";
import { document, fakeEmbedder, vector } from "./fakes";
import { ingest } from "./ingest";
import { loadKnowledgeBase } from "./load";
import { createPgChunkStore, type StoredChunk } from "./store";
import { createTestDatabase } from "./testDatabase";

const database = createTestDatabase();
const { pool } = database;
const store = createPgChunkStore(pool);

const rows = async (sourceId: string) =>
  (
    await pool.query(
      "SELECT id, chunk_index, content, metadata FROM rag_chunks WHERE source_id = $1 ORDER BY chunk_index",
      [sourceId],
    )
  ).rows;

describe("PostgreSQL chunk store", () => {
  before(database.setup);
  after(database.teardown);

  it("ingests the knowledge base idempotently", async () => {
    const chunks = await chunkDocuments((await loadKnowledgeBase("knowledge-base")).documents);
    const { embed, texts } = fakeEmbedder();
    const first = await ingest({ chunks, dryRun: false, store, embed });
    assert.equal(first.sources.reduce((sum, s) => sum + (s.written ?? 0), 0), chunks.length);
    const before = await rows("umzug.md");

    texts.length = 0;
    const second = await ingest({ chunks, dryRun: false, store, embed });
    assert.deepEqual(texts, []);
    assert.ok(second.sources.every((s) => s.written === 0 && s.deleted === 0));
    assert.deepEqual(await rows("umzug.md"), before);
  });

  it("reuses stored embeddings, updates metadata and removes obsolete rows", async () => {
    const { embed, texts } = fakeEmbedder();
    const run = async (...documents: ReturnType<typeof document>[]) =>
      ingest({ chunks: await chunkDocuments(documents), dryRun: false, store, embed });
    await run(document("x.md", "erster"), document("x.md", "zweiter"));
    texts.length = 0;
    const report = await run(document("x.md", "zweiter", "Neu"));
    assert.deepEqual(texts, []);
    assert.deepEqual([report.sources[0]!.written, report.sources[0]!.deleted], [1, 1]);
    assert.deepEqual(
      (await rows("x.md")).map((row) => [row.content, row.metadata]),
      [["zweiter", { section: "Neu" }]],
    );
  });

  it("keeps the previous rows of a source when its transaction fails", async () => {
    const chunk: StoredChunk = {
      chunkIndex: 0,
      sourceType: "markdown",
      content: "alt",
      contentHash: "alt",
      metadata: {},
      embedding: vector(1),
    };
    await store.replaceSource("y.md", [chunk]);
    // The second row violates the source_type check after the first was already rewritten.
    const invalid = { ...chunk, chunkIndex: 1, sourceType: "txt" as never };
    await assert.rejects(store.replaceSource("y.md", [{ ...chunk, content: "neu" }, invalid]), /check constraint/);
    assert.deepEqual((await rows("y.md")).map((row) => row.content), ["alt"]);
    assert.deepEqual((await store.findEmbeddings(["alt"])).get("alt"), vector(1));
  });
});
