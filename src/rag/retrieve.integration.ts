/* Retrieval against a real PostgreSQL + pgvector with hand-made embeddings. No OpenAI calls. */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { EMBEDDING_DIMENSIONS } from "./config";
import { createRetriever } from "./retrieve";
import { createPgChunkSearch, createPgChunkStore } from "./store";
import { createTestDatabase } from "./testDatabase";

const database = createTestDatabase();
const search = createPgChunkSearch(database.pool);

/** A unit vector at `degrees` from the first axis, so cosine similarity to angle(0) is cos(degrees). */
function angle(degrees: number): number[] {
  const radians = (degrees * Math.PI) / 180;
  return [Math.cos(radians), Math.sin(radians), ...new Array<number>(EMBEDDING_DIMENSIONS - 2).fill(0)];
}

describe("PostgreSQL hybrid retrieval", () => {
  before(async () => {
    await database.setup();
    const store = createPgChunkStore(database.pool);
    const add = (sourceId: string, content: string, degrees: number) =>
      store.replaceSource(sourceId, [
        {
          chunkIndex: 0,
          sourceType: "markdown",
          content,
          contentHash: sourceId,
          metadata: { section: sourceId },
          embedding: angle(degrees),
        },
      ]);
    await add("umzug.md", "Bitte melden Sie Ihren Umzug rechtzeitig.", 60);
    await add("umzuege.md", "Umzüge melden: Jeden Umzug melden Sie online.", 80);
    await add("abschlag.md", "Der Abschlag ist ein monatlicher Teilbetrag.", 0);
    for (let i = 0; i < 25; i++) await add(`fuell-${String(i).padStart(2, "0")}.md`, "Zähler", 90);
  });
  after(database.teardown);

  it("matches German word forms with websearch syntax, ranked by ts_rank_cd", async () => {
    const hits = await search.searchText("Umzüge melden", 20);
    assert.deepEqual(hits.map((hit) => hit.sourceId), ["umzuege.md", "umzug.md"]);
    assert.ok(hits[0]!.score > hits[1]!.score && hits[1]!.score > 0);
    assert.deepEqual((await search.searchText("Umzug -rechtzeitig", 20)).map((hit) => hit.sourceId), ["umzuege.md"]);
    // Hostile or meaningless input is just a query.
    for (const query of ["der die das", "'; DROP TABLE rag_chunks; --", '"unbalanced & | ! (']) {
      await search.searchText(query, 20);
    }
  });

  it("orders exact vector search by cosine similarity, with a deterministic limit", async () => {
    const hits = await search.searchVector(angle(0), 20);
    assert.equal(hits.length, 20);
    assert.deepEqual(hits.slice(0, 4).map((hit) => hit.sourceId), ["abschlag.md", "umzug.md", "umzuege.md", "fuell-00.md"]);
    assert.ok(Math.abs(hits[0]!.score - 1) < 1e-6);
    assert.ok(Math.abs(hits[1]!.score - 0.5) < 1e-6);
  });

  it("fuses both searches and returns source metadata", async () => {
    const retrieve = createRetriever({ search, embed: async () => [angle(0)], topK: 3 });
    const results = await retrieve("Umzug melden");
    assert.deepEqual(
      results.map((result) => [result.sourceId, result.textMatch?.rank ?? null, result.vectorMatch?.rank]),
      [["umzuege.md", 1, 3], ["umzug.md", 2, 2], ["abschlag.md", null, 1]],
    );
    assert.deepEqual(results[0]!.metadata, { section: "umzuege.md" });
    assert.equal(results[0]!.sourceType, "markdown");
  });

  it("returns nothing from an empty table", async () => {
    await database.pool.query("DELETE FROM rag_chunks");
    assert.deepEqual(await createRetriever({ search, embed: async () => [angle(0)] })("Umzug"), []);
  });
});
