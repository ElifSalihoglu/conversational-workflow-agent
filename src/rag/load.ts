/*
 * Loads knowledge-base files and normalizes them into LangChain Documents:
 * one per Markdown heading section, JSON entry or PDF page. A file that cannot
 * be used is reported as skipped with a reason; it never yields partial content.
 * With provenance given, every document carries it and an unlisted file is skipped.
 * File system errors are not caught.
 */
import { readdir, readFile } from "node:fs/promises";
import { extname, join, relative, sep } from "node:path";
import { Document } from "@langchain/core/documents";
import { FormatError, InvalidPDFException, PasswordException, PDFParse } from "pdf-parse";
import { z } from "zod";
import type { Provenance } from "./provenance";

export type SourceType = "markdown" | "json" | "pdf";

export type SourceMetadata = Partial<Provenance> & {
  /** Path relative to the knowledge-base root, with "/" separators. */
  readonly sourceId: string;
  readonly sourceType: SourceType;
  /** Markdown heading path ("A > B") or JSON entry title. */
  readonly section?: string;
  /** JSON entry id. */
  readonly entryId?: string;
  /** PDF page number, starting at 1. */
  readonly page?: number;
};

export type SkipReason = "empty" | "malformed" | "unsupported" | "unclassified";
export type SkippedSource = { readonly sourceId: string; readonly reason: SkipReason };
export type LoadResult = {
  readonly documents: Document<SourceMetadata>[];
  readonly skipped: SkippedSource[];
};

type Section = { readonly content: string; readonly metadata?: Omit<SourceMetadata, "sourceId" | "sourceType"> };

const SOURCE_TYPES: Readonly<Record<string, SourceType>> = { ".md": "markdown", ".json": "json", ".pdf": "pdf" };

class MalformedSource extends Error {}

/** Same text, same result: Unicode NFC, LF line endings, no trailing blanks or surplus empty lines. */
function normalize(text: string): string {
  return text
    .normalize("NFC")
    .replace(/\r\n?/g, "\n")
    .replace(/[^\S\n]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function decodeUtf8(data: Uint8Array): string {
  try {
    // Also removes a byte order mark.
    return new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    throw new MalformedSource("not valid UTF-8");
  }
}

/** Splits at ATX headings outside fenced code. The heading stays in the text; headings without a body are dropped. */
function markdownSections(text: string): Section[] {
  const sections: Section[] = [];
  const path: { level: number; title: string }[] = [];
  let lines: string[] = [];
  let hasBody = false;
  let fence: string | null = null;

  const flush = () => {
    if (hasBody) {
      const section = path.map((heading) => heading.title).join(" > ");
      sections.push({ content: lines.join("\n"), ...(section ? { metadata: { section } } : {}) });
    }
    lines = [];
    hasBody = false;
  };

  for (const line of normalize(text).split("\n")) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker !== undefined) {
      if (fence === null) fence = marker;
      else if (marker.startsWith(fence)) fence = null;
    }
    const heading = fence === null ? /^(#{1,6})\s+(.*?)(?:\s+#+)?$/.exec(line) : null;
    if (heading) {
      flush();
      const level = heading[1]!.length;
      while (path.length > 0 && path[path.length - 1]!.level >= level) path.pop();
      path.push({ level, title: heading[2]! });
    } else if (line.trim() !== "") {
      hasBody = true;
    }
    lines.push(line);
  }
  flush();
  return sections;
}

const nonBlank = z.string().trim().min(1);

/** The only accepted JSON shape. */
const JsonSourceSchema = z.strictObject({
  title: nonBlank,
  entries: z.array(z.strictObject({ id: nonBlank, title: nonBlank, text: nonBlank })),
});

function jsonSections(raw: string): Section[] {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new MalformedSource("not valid JSON");
  }
  const parsed = JsonSourceSchema.safeParse(value);
  if (!parsed.success) throw new MalformedSource("unexpected JSON shape");
  const { entries } = parsed.data;
  if (new Set(entries.map((entry) => entry.id)).size !== entries.length) {
    throw new MalformedSource("duplicate entry id");
  }
  return entries.map((entry) => ({
    content: `${entry.title}\n\n${entry.text}`,
    metadata: { section: entry.title, entryId: entry.id },
  }));
}

/** Text layer only: pages without text (for example scans) yield nothing; there is no OCR. */
async function pdfSections(data: Uint8Array): Promise<Section[]> {
  // A copy: the parser may detach the buffer it is given. Verbosity 0 keeps library warnings out of the logs.
  const parser = new PDFParse({ data: new Uint8Array(data), verbosity: 0 });
  try {
    const { pages } = await parser.getText();
    return pages.map((page) => ({ content: page.text, metadata: { page: page.num } }));
  } catch (error) {
    if (error instanceof InvalidPDFException || error instanceof FormatError || error instanceof PasswordException) {
      throw new MalformedSource("unreadable PDF");
    }
    throw error;
  } finally {
    await parser.destroy();
  }
}

export async function loadSource(path: string, sourceId: string): Promise<LoadResult> {
  const skip = (reason: SkipReason): LoadResult => ({ documents: [], skipped: [{ sourceId, reason }] });
  const sourceType = SOURCE_TYPES[extname(path).toLowerCase()];
  if (sourceType === undefined) return skip("unsupported");

  const data = await readFile(path);
  if (data.length === 0) return skip("empty");

  let sections: Section[];
  try {
    if (sourceType === "pdf") sections = await pdfSections(data);
    else if (sourceType === "json") sections = jsonSections(decodeUtf8(data));
    else sections = markdownSections(decodeUtf8(data));
  } catch (error) {
    if (error instanceof MalformedSource) return skip("malformed");
    throw error;
  }

  const documents = sections.flatMap(({ content, metadata }) => {
    const pageContent = normalize(content);
    return pageContent
      ? [new Document<SourceMetadata>({ pageContent, metadata: { sourceId, sourceType, ...metadata } })]
      : [];
  });
  return documents.length > 0 ? { documents, skipped: [] } : skip("empty");
}

/** Loads every file below `root`, ordered by source id. */
export async function loadKnowledgeBase(
  root: string,
  provenance?: ReadonlyMap<string, Provenance>,
): Promise<LoadResult> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);
      return { path, sourceId: relative(root, path).split(sep).join("/").normalize("NFC") };
    })
    // Code unit order, independent of locale and file system.
    .sort((a, b) => (a.sourceId < b.sourceId ? -1 : 1));

  const result: LoadResult = { documents: [], skipped: [] };
  for (const file of files) {
    const { documents, skipped } = await loadSource(file.path, file.sourceId);
    const origin = provenance?.get(file.sourceId);
    if (provenance && !origin && documents.length > 0) {
      result.skipped.push({ sourceId: file.sourceId, reason: "unclassified" });
      continue;
    }
    for (const document of documents) document.metadata = { ...document.metadata, ...origin };
    result.documents.push(...documents);
    result.skipped.push(...skipped);
  }
  return result;
}
