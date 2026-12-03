/* Test doubles for the embedding and storage boundaries. Used by tests only. */
import { Document } from "@langchain/core/documents";
import { EMBEDDING_DIMENSIONS } from "./config";
import type { Embedder } from "./embeddings";
import type { SourceMetadata } from "./load";
import type { ChunkStore, StoredChunk } from "./store";

export const vector = (first: number): number[] => [first, ...new Array<number>(EMBEDDING_DIMENSIONS - 1).fill(0.5)];

export const document = (sourceId: string, text: string, section?: string): Document<SourceMetadata> =>
  new Document<SourceMetadata>({
    pageContent: text,
    metadata: { sourceId, sourceType: "markdown", ...(section ? { section } : {}) },
  });

export function fakeEmbedder(): { embed: Embedder; texts: string[] } {
  const texts: string[] = [];
  return {
    texts,
    embed: async (input) => {
      texts.push(...input);
      return input.map((text) => vector(text.length));
    },
  };
}

export function createMemoryStore(): ChunkStore & { rows(sourceId: string): readonly StoredChunk[] } {
  const sources = new Map<string, readonly StoredChunk[]>();
  return {
    rows: (sourceId) => sources.get(sourceId) ?? [],
    countBySource: async () => new Map([...sources].map(([id, rows]) => [id, rows.length])),
    findEmbeddings: async (hashes) =>
      new Map(
        [...sources.values()]
          .flat()
          .filter((row) => hashes.includes(row.contentHash))
          .map((row) => [row.contentHash, [...row.embedding]]),
      ),
    replaceSource: async (sourceId, chunks) => {
      const before = sources.get(sourceId)?.length ?? 0;
      if (chunks.length > 0) sources.set(sourceId, chunks);
      else sources.delete(sourceId);
      return { written: chunks.length, deleted: Math.max(0, before - chunks.length) };
    },
  };
}
