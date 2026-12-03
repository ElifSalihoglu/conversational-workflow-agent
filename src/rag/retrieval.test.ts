import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { EventLogger } from "../observability/logger";
import { fakeEmbedder, vector } from "./fakes";
import { CANDIDATES_PER_METHOD, createRetriever, MAX_QUERY_CHARS, RetrievalError, sanitizeQuery } from "./retrieve";
import { reciprocalRankFusion, RRF_K } from "./rrf";
import type { ChunkSearch, SearchHit } from "./store";

const ref = (sourceId: string, chunkIndex = 0) => ({ sourceId, chunkIndex });

const hit = (sourceId: string, score: number): SearchHit => ({
  sourceId,
  chunkIndex: 0,
  sourceType: "markdown",
  content: `Inhalt ${sourceId}`,
  metadata: { section: sourceId },
  score,
});

function fakeSearch(text: SearchHit[] = [], vectors: SearchHit[] = []) {
  const calls: [string, unknown, number][] = [];
  const search: ChunkSearch = {
    searchText: async (query, limit) => {
      calls.push(["text", query, limit]);
      return text;
    },
    searchVector: async (embedding, limit) => {
      calls.push(["vector", embedding[0], limit]);
      return vectors;
    },
  };
  return { search, calls };
}

function recordingLogger() {
  const lines: string[] = [];
  const log: EventLogger = {
    info: (event, fields) => lines.push(JSON.stringify({ event, ...fields })),
    error: (event, fields) => lines.push(JSON.stringify({ event, ...fields })),
  };
  return { log, lines };
}

describe("reciprocalRankFusion", () => {
  it("sums 1/(60 + rank) over both rankings, one entry per chunk", () => {
    const fused = reciprocalRankFusion([
      [ref("a"), ref("b"), ref("a")],
      [ref("b"), ref("c")],
    ]);
    assert.equal(RRF_K, 60);
    assert.deepEqual(
      fused.map(({ score, matches }) => [
        (matches[0] ?? matches[1])!.item.sourceId,
        score,
        matches.map((match) => match?.rank ?? null),
      ]),
      [
        ["b", 1 / 61 + 1 / 62, [2, 1]],
        ["a", 1 / 61, [1, null]],
        ["c", 1 / 62, [null, 2]],
      ],
    );
  });

  it("breaks ties by best rank, source id and chunk index, whatever the order of the rankings", () => {
    const first = [ref("z"), ref("b", 10)];
    const second = [ref("b", 2), ref("a")];
    const order = (rankings: (typeof first)[]) =>
      reciprocalRankFusion(rankings).map(({ matches }) => {
        const { sourceId, chunkIndex } = matches.find((match) => match !== null)!.item;
        return `${sourceId}:${chunkIndex}`;
      });
    assert.deepEqual(order([first, second]), ["b:2", "z:0", "a:0", "b:10"]);
    assert.deepEqual(order([second, first]), order([first, second]));
    assert.deepEqual(reciprocalRankFusion([[], []]), []);
  });
});

describe("sanitizeQuery", () => {
  it("removes identifiers, secrets and control characters and bounds the length", () => {
    const cases: [string, string, string[]?][] = [
      ["  Wann\u0000 wird\n\tabgelesen? ", "Wann wird abgelesen?"],
      ["Abschlag, Kundennummer 4711 und max@example.org", "Abschlag, Kundennummer und"],
      ["Rechnung für Erika bitte", "Rechnung für bitte", ["Erika"]],
      [" \n ", ""],
      ["?!…", ""],
      ["max@example.org", ""],
    ];
    for (const [query, expected, secrets] of cases) assert.equal(sanitizeQuery(query, secrets), expected, query);
    assert.equal(sanitizeQuery(`${"a".repeat(MAX_QUERY_CHARS - 1)}😀`).length, MAX_QUERY_CHARS - 1);
  });
});

describe("retriever", () => {
  it("searches with the sanitized query and returns fused top results with scores and ranks", async () => {
    const { search, calls } = fakeSearch([hit("a", 0.4), hit("b", 0.2)], [hit("b", 0.9), hit("c", 0.8)]);
    const { embed, texts } = fakeEmbedder();
    const results = await createRetriever({ search, embed, topK: 2 })("Umzug an max@example.org");

    assert.deepEqual(texts, ["Umzug an"]);
    assert.deepEqual(calls, [
      ["text", "Umzug an", CANDIDATES_PER_METHOD],
      ["vector", "Umzug an".length, CANDIDATES_PER_METHOD],
    ]);
    const { score: _, ...b } = hit("b", 0);
    assert.deepEqual(results[0], {
      ...b,
      score: 1 / 62 + 1 / 61,
      textMatch: { rank: 2, score: 0.2 },
      vectorMatch: { rank: 1, score: 0.9 },
    });
    assert.deepEqual(results.map((result) => [result.sourceId, result.vectorMatch === null]), [["b", false], ["a", true]]);
  });

  it("returns five results by default and none for an empty query or empty store", async () => {
    const many = Array.from({ length: 8 }, (_, i) => hit(`s${i}`, 1));
    const { embed, texts } = fakeEmbedder();
    assert.equal((await createRetriever({ search: fakeSearch(many).search, embed })("Frage")).length, 5);
    assert.deepEqual(await createRetriever({ search: fakeSearch().search, embed })("Frage"), []);

    texts.length = 0;
    const { search, calls } = fakeSearch(many);
    assert.deepEqual(await createRetriever({ search, embed })("  ?? "), []);
    assert.deepEqual([texts, calls], [[], []]);
  });

  it("fails as a whole, naming the stage, and never logs query or content", async () => {
    const secretive = new Error("Geheimfrage Inhalt");
    const fail = async () => Promise.reject(secretive);
    const working = fakeSearch([hit("a", 1)]).search;
    const { embed } = fakeEmbedder();
    const cases: [RetrievalError["stage"], Parameters<typeof createRetriever>[0]][] = [
      ["embedding", { search: working, embed: fail }],
      ["embedding", { search: working, embed: async () => [[1]] }],
      ["database", { search: { ...working, searchText: fail }, embed }],
      ["database", { search: { ...working, searchVector: fail }, embed }],
    ];
    const { log, lines } = recordingLogger();
    for (const [stage, deps] of cases) {
      await assert.rejects(
        createRetriever({ ...deps, log })("Geheimfrage"),
        (error) => error instanceof RetrievalError && error.stage === stage && !error.message.includes("Geheim"),
      );
    }
    await createRetriever({ search: working, embed: async () => [vector(1)], log })("Geheimfrage");
    assert.equal(lines.length, cases.length + 1);
    assert.doesNotMatch(lines.join("\n"), /Geheim|Inhalt/);
  });
});
