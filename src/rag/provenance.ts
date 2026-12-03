/*
 * Document provenance from the source manifest (knowledge-sources/manifest.json,
 * outside the ingestion directory): classification, source URLs, verification
 * date and validity limits. The loader copies it onto every document.
 */
import { readFile } from "node:fs/promises";
import { z } from "zod";

const date = z.iso.date();

const ProvenanceSchema = z
  .object({
    classification: z.enum(["industry_fact", "fictional_policy"]),
    sources: z.array(z.url()),
    verifiedOn: date.optional(),
    validFrom: date.optional(),
    validUntil: date.optional(),
    /** German; shown to customers with answers that rely on the document. */
    validityNote: z.string().trim().min(1).optional(),
  })
  .refine((d) => d.classification !== "industry_fact" || (d.sources.length > 0 && d.verifiedOn !== undefined), {
    message: "an industry_fact needs sources and verifiedOn",
  })
  .refine((d) => !d.validFrom || !d.validUntil || d.validFrom <= d.validUntil, {
    message: "validFrom is after validUntil",
  });

const ManifestSchema = z.object({ documents: z.array(ProvenanceSchema.and(z.object({ path: z.string().min(1) }))) });

export type Classification = z.infer<typeof ProvenanceSchema>["classification"];

export type Provenance = {
  readonly classification: Classification;
  readonly sourceUrls: readonly string[];
  readonly verifiedOn?: string;
  readonly validFrom?: string;
  readonly validUntil?: string;
  readonly validityNote?: string;
};

/** Provenance by source id. An unreadable or invalid manifest throws. */
export async function loadProvenance(manifestPath: string): Promise<Map<string, Provenance>> {
  const { documents } = ManifestSchema.parse(JSON.parse(await readFile(manifestPath, "utf8")));
  const bySource = new Map<string, Provenance>();
  for (const { path, sources, classification, ...dates } of documents) {
    if (bySource.has(path)) throw new Error(`Duplicate manifest entry: ${path}`);
    bySource.set(path, { classification, sourceUrls: sources, ...dates });
  }
  return bySource;
}
