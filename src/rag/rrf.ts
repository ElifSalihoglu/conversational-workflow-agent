/*
 * Reciprocal Rank Fusion: score = sum over rankings of 1 / (k + rank), ranks
 * starting at 1, all rankings weighted equally. Pure; only ranks matter, never
 * the original scores, which are not comparable between search methods.
 */
export const RRF_K = 60;

export type ChunkRef = { readonly sourceId: string; readonly chunkIndex: number };

export type Ranked<T> = { readonly item: T; readonly rank: number };

export type Fused<T> = {
  readonly score: number;
  /** One entry per input ranking, in input order; null where the chunk is missing from it. */
  readonly matches: readonly (Ranked<T> | null)[];
};

const keyOf = ({ sourceId, chunkIndex }: ChunkRef): string => JSON.stringify([sourceId, chunkIndex]);

/**
 * Merges rankings (best first) into one entry per chunk. A chunk repeated within
 * a ranking counts once, at its best rank. Ties are broken by best single rank,
 * then source id (code unit order), then chunk index.
 */
export function reciprocalRankFusion<T extends ChunkRef>(
  rankings: readonly (readonly T[])[],
  k: number = RRF_K,
): Fused<T>[] {
  const chunks = new Map<string, { ref: T; matches: (Ranked<T> | null)[] }>();
  rankings.forEach((ranking, list) => {
    ranking.forEach((item, position) => {
      const key = keyOf(item);
      let chunk = chunks.get(key);
      if (!chunk) {
        chunk = { ref: item, matches: rankings.map(() => null) };
        chunks.set(key, chunk);
      }
      chunk.matches[list] ??= { item, rank: position + 1 };
    });
  });

  return [...chunks.values()]
    .map(({ ref, matches }) => {
      const ranks = matches.flatMap((match) => (match ? [match.rank] : []));
      // Summed smallest first, so equal rank sets give bit-identical scores whatever the number of rankings.
      const score = ranks.sort((a, b) => b - a).reduce((sum, rank) => sum + 1 / (k + rank), 0);
      return { ref, matches, score, best: Math.min(...ranks) };
    })
    .sort(
      (a, b) =>
        b.score - a.score ||
        a.best - b.best ||
        (a.ref.sourceId < b.ref.sourceId ? -1 : a.ref.sourceId > b.ref.sourceId ? 1 : 0) ||
        a.ref.chunkIndex - b.ref.chunkIndex,
    )
    .map(({ score, matches }) => ({ score, matches }));
}
