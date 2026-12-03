/*
 * Splits loaded Documents into chunks.
 *
 * Length measurement: ESTIMATED tokens = characters / 3 (JavaScript string
 * length), not a tokenizer count. The target of 500 tokens with 75 overlap is
 * therefore at most 1500 characters with up to 225 characters of overlap.
 * German prose is usually above 3 characters per cl100k_base token (the
 * encoding of text-embedding-3-small), so real counts tend to be lower than
 * the estimate; dense text such as number tables can exceed it.
 * Overlap applies only inside one section or page, and the splitter may use
 * less of it to break at a paragraph, line or word boundary.
 */
import { createHash } from "node:crypto";
import { Document } from "@langchain/core/documents";
import { RecursiveCharacterTextSplitter } from "@langchain/textsplitters";
import type { SourceMetadata } from "./load";

export const CHARS_PER_TOKEN = 3;
export const CHUNK_TOKENS = 500;
export const CHUNK_OVERLAP_TOKENS = 75;

export const estimateTokens = (text: string): number => text.length / CHARS_PER_TOKEN;

export type ChunkMetadata = SourceMetadata & {
  /** Position within the source, starting at 0. */
  readonly chunkIndex: number;
  /** SHA-256 (hex) of the chunk text. */
  readonly contentHash: string;
};

const splitter = new RecursiveCharacterTextSplitter({
  chunkSize: CHUNK_TOKENS,
  chunkOverlap: CHUNK_OVERLAP_TOKENS,
  lengthFunction: estimateTokens,
});

export async function chunkDocuments(
  documents: readonly Document<SourceMetadata>[],
): Promise<Document<ChunkMetadata>[]> {
  const nextIndex = new Map<string, number>();
  const chunks: Document<ChunkMetadata>[] = [];
  for (const { pageContent, metadata } of documents) {
    for (const content of await splitter.splitText(pageContent)) {
      const chunkIndex = nextIndex.get(metadata.sourceId) ?? 0;
      nextIndex.set(metadata.sourceId, chunkIndex + 1);
      const contentHash = createHash("sha256").update(content, "utf8").digest("hex");
      chunks.push(
        new Document<ChunkMetadata>({ pageContent: content, metadata: { ...metadata, chunkIndex, contentHash } }),
      );
    }
  }
  return chunks;
}
