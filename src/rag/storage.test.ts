import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type OpenAI from "openai";
import { chunkDocuments } from "./chunk";
import { createOpenAIEmbedder, EMBEDDING_BATCH_SIZE, EmbeddingError } from "./embeddings";
import { createMemoryStore, document, fakeEmbedder, vector } from "./fakes";
import { ingest, IngestError, PruneRefused } from "./ingest";
import { createPgChunkStore } from "./store";

type Item = { index: number; embedding: number[] };

function fakeClient(respond: (input: string[], call: number) => Item[]) {
  const requests: { model: string; input: string[] }[] = [];
  const create = async (body: { model: string; input: string[] }) => {
    requests.push(body);
    return { data: respond(body.input, requests.length), usage: { prompt_tokens: 1 } };
  };
  return { requests, client: { embeddings: { create } } as unknown as Pick<OpenAI, "embeddings"> };
}

const answer = (input: string[]): Item[] => input.map((text, index) => ({ index, embedding: vector(Number(text)) }));

describe("OpenAI embedder", () => {
  it("embeds in batches and returns vectors in input order", async () => {
    const { client, requests } = fakeClient((input) => answer(input).reverse());
    const texts = Array.from({ length: EMBEDDING_BATCH_SIZE + 1 }, (_, i) => String(i));
    const vectors = await createOpenAIEmbedder({ client })(texts);
    assert.deepEqual(requests.map((request) => request.input.length), [EMBEDDING_BATCH_SIZE, 1]);
    assert.equal(requests[0]!.model, "text-embedding-3-small");
    assert.deepEqual(vectors.map((v) => v[0]), texts.map(Number));
  });

  it("rejects unusable responses", async () => {
    const cases: [string, (input: string[]) => Item[]][] = [
      ["wrong dimension", (input) => input.map((_, index) => ({ index, embedding: [1] }))],
      ["not finite", (input) => input.map((_, index) => ({ index, embedding: vector(Number.NaN) }))],
      ["missing vector", (input) => answer(input).slice(1)],
      ["repeated index", (input) => answer(input).map((item) => ({ ...item, index: 0 }))],
      ["index out of range", (input) => answer(input).map((item) => ({ ...item, index: item.index + 1 }))],
    ];
    for (const [name, respond] of cases) {
      const embed = createOpenAIEmbedder({ client: fakeClient(respond).client });
      await assert.rejects(embed(["1", "2"]), EmbeddingError, name);
    }
  });

  it("retries transient failures only, through the reliability layer", async () => {
    const failing = (status: number) =>
      fakeClient((input, call) => {
        if (call === 1) throw Object.assign(new Error("upstream"), { status });
        return answer(input);
      });
    const deps = { sleep: async () => {} };
    const transient = failing(500);
    await createOpenAIEmbedder({ client: transient.client, deps })(["1"]);
    assert.equal(transient.requests.length, 2);
    const permanent = failing(401);
    await assert.rejects(createOpenAIEmbedder({ client: permanent.client, deps })(["1"]), /authentication/);
    assert.equal(permanent.requests.length, 1);
  });
});

describe("ingest", () => {
  const chunked = (...documents: ReturnType<typeof document>[]) => chunkDocuments(documents);

  it("embeds only unknown text, updates metadata and removes obsolete chunks", async () => {
    const store = createMemoryStore();
    const { embed, texts } = fakeEmbedder();
    const first = await chunked(document("a.md", "eins"), document("a.md", "zwei"), document("a.md", "drei"));
    await ingest({ chunks: first, dryRun: false, store, embed });
    assert.deepEqual(texts, ["eins", "zwei", "drei"]);

    texts.length = 0;
    // "eins" moves to another source, "zwei" gets a new section, "drei" disappears.
    const second = await chunked(document("a.md", "zwei", "Neu"), document("b.md", "eins"), document("b.md", "vier"));
    const report = await ingest({ chunks: second, dryRun: false, store, embed });
    assert.deepEqual(texts, ["vier"]);
    assert.deepEqual(report.sources.map((s) => [s.sourceId, s.embedded, s.deleted]), [["a.md", 0, 2], ["b.md", 1, 0]]);
    assert.deepEqual(store.rows("a.md").map((row) => [row.content, row.metadata.section]), [["zwei", "Neu"]]);
  });

  it("leaves a failing source untouched and keeps sources that have no chunks", async () => {
    const store = createMemoryStore();
    const { embed } = fakeEmbedder();
    const first = await chunked(document("a.md", "alt"), document("gone.md", "weg"), document("bad.md", "x"));
    await ingest({ chunks: first, dryRun: false, store, embed });

    const failing = async () => Promise.reject(new EmbeddingError("down"));
    await assert.rejects(
      ingest({ chunks: await chunked(document("a.md", "neu")), dryRun: false, store, embed: failing }),
      (error) => error instanceof IngestError && error.sourceId === "a.md",
    );
    assert.deepEqual(store.rows("a.md").map((row) => row.content), ["alt"]);

    const chunks = await chunked(document("a.md", "alt"));
    const report = await ingest({ chunks, skippedSourceIds: ["bad.md"], dryRun: false, store, embed });
    assert.deepEqual(report.orphaned, ["gone.md"]);
    assert.equal(store.rows("gone.md").length, 1);
    assert.equal(store.rows("bad.md").length, 1);
  });

  it("prunes rows of deleted or renamed files only on request, planning them in a dry run", async () => {
    const store = createMemoryStore();
    const { embed, texts } = fakeEmbedder();
    const before = await chunked(document("a.md", "eins"), document("old.md", "zwei"));
    await ingest({ chunks: before, dryRun: false, store, embed });
    const chunks = await chunked(document("a.md", "eins"), document("new.md", "zwei"));
    texts.length = 0;

    const plan = await ingest({ chunks, prune: true, dryRun: true, store });
    assert.deepEqual(plan.pruned, [{ sourceId: "old.md", rows: 1 }]);
    assert.equal(store.rows("old.md").length, 1);

    const report = await ingest({ chunks, prune: true, dryRun: false, store, embed });
    assert.deepEqual([report.pruned, report.orphaned], [[{ sourceId: "old.md", rows: 1 }], []]);
    assert.deepEqual([...(await store.countBySource()).keys()].sort(), ["a.md", "new.md"]);
    // A renamed file keeps its embeddings.
    assert.deepEqual(texts, []);
  });

  it("refuses to prune, before changing anything, when the load looks incomplete", async () => {
    const store = createMemoryStore();
    const { embed, texts } = fakeEmbedder();
    await ingest({ chunks: await chunked(document("a.md", "eins"), document("b.md", "zwei")), dryRun: false, store, embed });
    texts.length = 0;
    const changed = await chunked(document("a.md", "neu"));
    const cases: [string, Awaited<ReturnType<typeof chunked>>, string[]][] = [
      ["a file failed to load", changed, ["bad.md"]],
      ["nothing loaded", [], []],
      ["no stored source is present", await chunked(document("elsewhere.md", "neu")), []],
    ];
    for (const [name, chunks, skippedSourceIds] of cases) {
      for (const dryRun of [true, false]) {
        await assert.rejects(ingest({ chunks, skippedSourceIds, prune: true, dryRun, store, embed }), PruneRefused, name);
      }
    }
    assert.deepEqual(texts, []);
    assert.deepEqual(["a.md", "b.md"].map((id) => store.rows(id)[0]?.content), ["eins", "zwei"]);
  });

  it("plans a dry run without writing, with or without a store", async () => {
    const store = createMemoryStore();
    const first = await chunked(document("a.md", "eins"), document("a.md", "zwei"));
    await ingest({ chunks: first, dryRun: false, store, embed: fakeEmbedder().embed });
    const chunks = await chunked(document("a.md", "eins"), document("b.md", "neu"), document("c.md", "neu"));
    const plan = async (reader?: typeof store) =>
      (await ingest({ chunks, dryRun: true, ...(reader ? { store: reader } : {}) })).sources.map((r) => [
        r.embedded,
        r.deleted,
      ]);
    assert.deepEqual(await plan(store), [[0, 1], [1, 0], [0, 0]]);
    assert.deepEqual(await plan(), [[1, 0], [1, 0], [0, 0]]);
    assert.equal(store.rows("a.md").length, 2);
    assert.equal(store.rows("b.md").length, 0);
  });
});

describe("PostgreSQL store", () => {
  it("rolls back and releases the connection when a write fails", async () => {
    const statements: string[] = [];
    const released: unknown[] = [];
    const client = {
      query: async (sql: string) => {
        statements.push(sql.trim().split(/\s+/)[0]!);
        if (sql.includes("INSERT")) throw new Error("write failed");
        return { rowCount: 0 };
      },
      release: (broken: unknown) => released.push(broken),
    };
    const store = createPgChunkStore({ connect: async () => client } as never);
    const chunk = {
      chunkIndex: 0,
      sourceType: "markdown" as const,
      content: "x",
      contentHash: "h",
      metadata: {},
      embedding: vector(1),
    };
    await assert.rejects(store.replaceSource("a.md", [chunk]), /write failed/);
    assert.deepEqual(statements, ["BEGIN", "SELECT", "INSERT", "ROLLBACK"]);
    assert.deepEqual(released, [false]);
  });
});
