import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { chunkDocuments } from "./chunk";
import { createMemoryStore, fakeEmbedder } from "./fakes";
import { ingest } from "./ingest";
import { loadKnowledgeBase } from "./load";
import { loadProvenance } from "./provenance";

const repoPath = (path: string) => fileURLToPath(new URL(`../../${path}`, import.meta.url));

const FACT = {
  path: "fakt.md",
  classification: "industry_fact",
  sources: ["https://example.org/gesetz"],
  verifiedOn: "2026-12-03",
  validFrom: "2026-08-01",
  validUntil: "2026-12-31",
  validityNote: "Nur 2026.",
};

async function fixture(t: TestContext, documents: object[], files: Record<string, string> = {}) {
  const root = await mkdtemp(join(tmpdir(), "rag-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "kb"));
  for (const [name, content] of Object.entries(files)) await writeFile(join(root, "kb", name), content);
  await writeFile(join(root, "manifest.json"), JSON.stringify({ documents }));
  return { kb: join(root, "kb"), manifest: join(root, "manifest.json") };
}

describe("document provenance", () => {
  it("reaches every chunk and its stored metadata, and excludes unlisted files", async (t) => {
    const long = Array.from({ length: 600 }, (_, i) => `Wort${i}`).join(" ");
    const { kb, manifest } = await fixture(t, [FACT, { path: "regel.md", classification: "fictional_policy", sources: [] }], {
      "fakt.md": `# A\n\n${long}`,
      "regel.md": "Regel",
      "neu.md": "Ohne Einordnung",
    });
    const { documents, skipped } = await loadKnowledgeBase(kb, await loadProvenance(manifest));
    assert.deepEqual(skipped, [{ sourceId: "neu.md", reason: "unclassified" }]);

    const store = createMemoryStore();
    await ingest({ chunks: await chunkDocuments(documents), dryRun: false, store, embed: fakeEmbedder().embed });
    const { path: _, sources: sourceUrls, ...rest } = FACT;
    assert.ok(store.rows("fakt.md").length > 1);
    for (const row of store.rows("fakt.md")) assert.deepEqual(row.metadata, { section: "A", ...rest, sourceUrls });
    assert.deepEqual(store.rows("regel.md")[0]!.metadata, { classification: "fictional_policy", sourceUrls: [] });
  });

  it("rejects a manifest with incomplete or contradictory entries", async (t) => {
    const cases: [string, object[]][] = [
      ["unknown classification", [{ ...FACT, classification: "fact" }]],
      ["fact without sources", [{ ...FACT, sources: [] }]],
      ["fact without verification date", [{ ...FACT, verifiedOn: undefined }]],
      ["impossible date", [{ ...FACT, validUntil: "2026-13-01" }]],
      ["reversed validity", [{ ...FACT, validUntil: "2026-01-01" }]],
      ["duplicate", [FACT, FACT]],
    ];
    for (const [name, documents] of cases) {
      const { manifest } = await fixture(t, documents);
      await assert.rejects(loadProvenance(manifest), name);
    }
  });

  it("classifies the whole shipped knowledge base, in step with the sources its documents name", async () => {
    const provenance = await loadProvenance(repoPath("knowledge-sources/manifest.json"));
    const { documents, skipped } = await loadKnowledgeBase(repoPath("knowledge-base"), provenance);
    assert.deepEqual(skipped, []);
    assert.deepEqual(new Set(documents.map((document) => document.metadata.sourceId)), new Set(provenance.keys()));
    for (const [sourceId, { classification, sourceUrls }] of provenance) {
      const raw = await readFile(repoPath(`knowledge-base/${sourceId}`), "latin1");
      const named = new Set(raw.match(/https:\/\/[^\s,")]+/g));
      assert.deepEqual(new Set(sourceUrls), named, sourceId);
      // The heading or title shown to readers says the same as the classification.
      assert.equal(raw.includes("Branchenwissen"), classification === "industry_fact", sourceId);
    }
  });
});
