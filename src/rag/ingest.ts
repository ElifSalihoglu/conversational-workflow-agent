/*
 * Ingestion of loaded chunks into the store. Stored embeddings are looked up by
 * content hash first; then, source by source, only unknown text is embedded and
 * the source is replaced in one transaction. A failure stops the run: the
 * failing source keeps its previous rows and earlier sources stay committed, so
 * a rerun resumes.
 *
 * Rows of deleted or renamed files are kept unless `prune` is set. Pruning runs
 * only after every source was ingested, and is refused before anything happens
 * when the load looks incomplete (see PruneRefused).
 */
import type { Document } from "@langchain/core/documents";
import type { ChunkMetadata } from "./chunk";
import type { Embedder } from "./embeddings";
import type { ChunkStore, StoredChunk } from "./store";

export type SourceReport = {
  readonly sourceId: string;
  readonly chunks: number;
  /** Texts sent (dry run: to be sent) to the embedding model. */
  readonly embedded: number;
  /** Rows inserted or changed; null in a dry run. */
  readonly written: number | null;
  /** Obsolete rows removed (dry run: to be removed). */
  readonly deleted: number;
};

export type IngestReport = {
  readonly sources: SourceReport[];
  /** Stored sources without a file in the knowledge base whose rows are kept. */
  readonly orphaned: string[];
  /** Such sources whose rows were removed (dry run: would be removed); empty unless pruning. */
  readonly pruned: { readonly sourceId: string; readonly rows: number }[];
};

export class IngestError extends Error {
  readonly sourceId: string;
  constructor(sourceId: string, cause: unknown) {
    super(`Ingestion of "${sourceId}" failed`, { cause });
    this.name = "IngestError";
    this.sourceId = sourceId;
  }
}

/** Pruning could delete rows of files that still exist; nothing was embedded, written or deleted. */
export class PruneRefused extends Error {
  constructor(reason: string) {
    super(`Prune refused: ${reason}. Nothing was changed.`);
    this.name = "PruneRefused";
  }
}

type Options = {
  readonly chunks: readonly Document<ChunkMetadata>[];
  /** Files that exist but yielded nothing: their stored rows are kept and not reported as orphaned. */
  readonly skippedSourceIds?: readonly string[];
  /** Remove the rows of stored sources that have no file any more. */
  readonly prune?: boolean;
} & (
  | { readonly dryRun: false; readonly store: ChunkStore; readonly embed: Embedder }
  /** A dry run only reads. Without a store it assumes an empty one. */
  | { readonly dryRun: true; readonly store?: Pick<ChunkStore, "countBySource" | "findEmbeddings"> }
);

export async function ingest(options: Options): Promise<IngestReport> {
  const bySource = new Map<string, Document<ChunkMetadata>[]>();
  for (const chunk of options.chunks) {
    const group = bySource.get(chunk.metadata.sourceId);
    if (group) group.push(chunk);
    else bySource.set(chunk.metadata.sourceId, [chunk]);
  }
  const { prune = false, skippedSourceIds = [] } = options;
  if (prune && skippedSourceIds.length > 0) throw new PruneRefused(`${skippedSourceIds.length} file(s) could not be loaded`);
  if (prune && bySource.size === 0) throw new PruneRefused("the knowledge base yielded no documents");
  const stored = (await options.store?.countBySource()) ?? new Map<string, number>();
  const present = new Set([...bySource.keys(), ...skippedSourceIds]);
  const orphaned = [...stored.keys()].filter((sourceId) => !present.has(sourceId)).sort();
  // Typically a wrong or partly mounted directory rather than a real clean-up.
  if (prune && stored.size > 0 && orphaned.length === stored.size) {
    throw new PruneRefused("none of the stored sources is in the knowledge base");
  }
  // Looked up before any write, so text that moves between sources is not embedded again.
  const allHashes = [...new Set(options.chunks.map((chunk) => chunk.metadata.contentHash))];
  const known = (await options.store?.findEmbeddings(allHashes)) ?? new Map<string, number[]>();
  /** Dry run only: texts an earlier source of this run would already have embedded. */
  const planned = new Set<string>();
  const sources: SourceReport[] = [];

  for (const [sourceId, documents] of bySource) {
    try {
      const textByHash = new Map(documents.map((document) => [document.metadata.contentHash, document.pageContent]));
      const missing = [...textByHash.keys()].filter((hash) => !known.has(hash) && !planned.has(hash));
      const report = { sourceId, chunks: documents.length, embedded: missing.length };

      if (options.dryRun) {
        for (const hash of missing) planned.add(hash);
        const deleted = Math.max(0, (stored.get(sourceId) ?? 0) - documents.length);
        sources.push({ ...report, written: null, deleted });
        continue;
      }

      if (missing.length > 0) {
        const vectors = await options.embed(missing.map((hash) => textByHash.get(hash)!));
        if (vectors.length !== missing.length) throw new Error("The embedder returned the wrong number of vectors");
        missing.forEach((hash, i) => known.set(hash, vectors[i]!));
      }
      const result = await options.store.replaceSource(
        sourceId,
        documents.map((document): StoredChunk => {
          const { sourceId: _, sourceType, chunkIndex, contentHash, ...metadata } = document.metadata;
          return {
            chunkIndex,
            sourceType,
            content: document.pageContent,
            contentHash,
            // Location within the source and provenance; absent values are not stored.
            metadata: Object.fromEntries(Object.entries(metadata).filter(([, value]) => value !== undefined)),
            embedding: known.get(contentHash)!,
          };
        }),
      );
      sources.push({ ...report, ...result });
    } catch (error) {
      throw new IngestError(sourceId, error);
    }
  }

  if (!prune) return { sources, orphaned, pruned: [] };
  const pruned: IngestReport["pruned"] = [];
  for (const sourceId of orphaned) {
    if (options.dryRun) {
      pruned.push({ sourceId, rows: stored.get(sourceId)! });
      continue;
    }
    try {
      // An empty replacement removes every row of the source in one transaction.
      pruned.push({ sourceId, rows: (await options.store.replaceSource(sourceId, [])).deleted });
    } catch (error) {
      throw new IngestError(sourceId, error);
    }
  }
  return { sources, orphaned: [], pruned };
}
