import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { chunkDocuments, CHUNK_OVERLAP_TOKENS, CHUNK_TOKENS, estimateTokens } from "./chunk";
import { loadKnowledgeBase } from "./load";

const KNOWLEDGE_BASE = fileURLToPath(new URL("../../knowledge-base", import.meta.url));

async function fixture(t: TestContext, files: Record<string, string | Uint8Array>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "rag-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), content);
  }
  return root;
}

/** A well-formed PDF with one page and no text layer, like a scan. */
function pdfWithoutText(): string {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((object, i) => {
    const offset = pdf.length;
    pdf += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return `${String(offset).padStart(10, "0")} 00000 n \n`;
  });
  const xref = pdf.length;
  return `${pdf}xref\n0 4\n0000000000 65535 f \n${offsets.join("")}trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}

describe("knowledge-base ingestion", () => {
  it("loads all three formats of the shipped knowledge base with their metadata", async () => {
    const { documents, skipped } = await loadKnowledgeBase(KNOWLEDGE_BASE);
    assert.deepEqual(skipped, []);
    const find = (part: string) => documents.find((document) => document.pageContent.includes(part))?.metadata;
    assert.deepEqual(find("Pro Quartal"), {
      sourceId: "abschlag-und-abrechnung.md",
      sourceType: "markdown",
      section: "Abschlag und Abrechnung > Abschlag > Anpassung",
    });
    assert.deepEqual(find("Stromausfall"), {
      sourceId: "serviceleistungen.json",
      sourceType: "json",
      section: "Störungen im Stromnetz",
      entryId: "stoerung",
    });
    assert.deepEqual(find("wird der Verbrauch geschätzt"), {
      sourceId: "zaehlerablesung.pdf",
      sourceType: "pdf",
      page: 2,
    });
  });

  it("tracks Markdown heading paths, ignoring headings in code and headings without a body", async (t) => {
    const root = await fixture(t, { "sub/a.md": "Intro\n\n# A\n\n## B\n\n```\n# not a heading\n```\n\n## C\nText\n" });
    const { documents } = await loadKnowledgeBase(root);
    assert.deepEqual(
      documents.map((document) => [document.metadata.sourceId, document.metadata.section]),
      [["sub/a.md", undefined], ["sub/a.md", "A > B"], ["sub/a.md", "A > C"]],
    );
    assert.match(documents[1]!.pageContent, /# not a heading/);
  });

  it("skips empty, malformed and unsupported files without affecting the others", async (t) => {
    const entry = { id: "x", title: "T", text: "Text" };
    const cases: [name: string, content: string | Uint8Array, reason: string][] = [
      ["blank.md", " \n\n", "empty"],
      ["headings-only.md", "# A\n## B\n", "empty"],
      ["no-entries.json", JSON.stringify({ title: "T", entries: [] }), "empty"],
      ["zero.pdf", "", "empty"],
      ["scan.pdf", pdfWithoutText(), "empty"],
      ["broken.json", "{", "malformed"],
      ["shape.json", JSON.stringify([entry]), "malformed"],
      ["duplicate.json", JSON.stringify({ title: "T", entries: [entry, entry] }), "malformed"],
      ["encoding.md", new Uint8Array([0x41, 0xff, 0xfe]), "malformed"],
      ["broken.pdf", "not a pdf", "malformed"],
      ["notes.docx", "Text", "unsupported"],
    ];
    const root = await fixture(t, { ...Object.fromEntries(cases), "ok.md": "Text" });
    const { documents, skipped } = await loadKnowledgeBase(root);
    assert.deepEqual(documents.map((document) => document.metadata.sourceId), ["ok.md"]);
    assert.deepEqual(
      Object.fromEntries(skipped.map((source) => [source.sourceId, source.reason])),
      Object.fromEntries(cases.map(([name, , reason]) => [name, reason])),
    );
  });

  it("chunks long sections within the size target, with overlap and indices running per source", async (t) => {
    const words = Array.from({ length: 800 }, (_, i) => `Wort${i}`).join(" ");
    const root = await fixture(t, { "a.md": `# Lang\n\n${words}\n\n# Kurz\n\nEnde`, "b.md": "Anfang" });
    const chunks = await chunkDocuments((await loadKnowledgeBase(root)).documents);

    const a = chunks.filter((chunk) => chunk.metadata.sourceId === "a.md");
    assert.ok(a.length > 3);
    assert.deepEqual(a.map((chunk) => chunk.metadata.chunkIndex), a.map((_, i) => i));
    assert.equal(a[a.length - 1]!.metadata.section, "Kurz");
    assert.equal(chunks[chunks.length - 1]!.metadata.chunkIndex, 0);
    assert.ok(chunks.every((chunk) => estimateTokens(chunk.pageContent) <= CHUNK_TOKENS));

    // Two full chunks from the middle of the long section share the end of one and the start of the next.
    const first = a[1]!.pageContent;
    const second = a[2]!.pageContent;
    const start = first.indexOf(`${second.split(" ")[0]} `);
    assert.ok(start > 0, "the next chunk starts inside the previous one");
    assert.ok(second.startsWith(first.slice(start)));
    assert.ok(estimateTokens(first.slice(start)) <= CHUNK_OVERLAP_TOKENS);
  });

  it("is deterministic, independent of line endings, byte order mark and Unicode form", async (t) => {
    const source = "# Zähler\n\nDer Zähler wird abgelesen.\n";
    const variant = `﻿${source.normalize("NFD").replace(/\n/g, "  \r\n")}`;
    const run = async (content: string) =>
      chunkDocuments((await loadKnowledgeBase(await fixture(t, { "a.md": content }))).documents);

    const chunks = await run(source);
    assert.deepEqual(await run(variant), chunks);
    assert.match(chunks[0]!.metadata.contentHash, /^[0-9a-f]{64}$/);
    assert.notEqual((await run(`${source}Neu.`))[0]!.metadata.contentHash, chunks[0]!.metadata.contentHash);
  });
});
