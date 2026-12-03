/*
 * RAG configuration. Read only when the feature is used; RAG_ENABLED=false
 * (the default) needs no database and no other RAG setting.
 */

/** Fixed: the schema column is vector(1536), the dimension of this model. */
export const EMBEDDING_MODEL = "text-embedding-3-small";
export const EMBEDDING_DIMENSIONS = 1536;

export const DEFAULT_RAG_TOP_K = 5;

export type RagConfig =
  | { readonly enabled: false }
  | { readonly enabled: true; readonly databaseUrl: string; readonly topK: number };

export class RagConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RagConfigError";
  }
}

type Env = Readonly<Record<string, string | undefined>>;

function readBoolean(env: Env, name: string, fallback: boolean): boolean {
  const raw = env[name]?.trim().toLowerCase();
  if (!raw) return fallback;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw new RagConfigError(`${name} must be "true" or "false", got "${env[name]}"`);
}

function readTopK(env: Env): number {
  const raw = env.RAG_TOP_K?.trim();
  if (!raw) return DEFAULT_RAG_TOP_K;
  const value = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(value) || value < 1 || value > 20) {
    throw new RagConfigError(`RAG_TOP_K must be an integer between 1 and 20, got "${raw}"`);
  }
  return value;
}

/** The validated DATABASE_URL; needed when RAG is enabled and for ingestion. */
export function readDatabaseUrl(env: Env = process.env): string {
  const raw = env.DATABASE_URL?.trim();
  if (!raw) throw new RagConfigError("DATABASE_URL is required");
  let protocol: string;
  try {
    protocol = new URL(raw).protocol;
  } catch {
    // The message never includes the value: it contains the password.
    throw new RagConfigError("DATABASE_URL is not a valid URL");
  }
  if (protocol !== "postgres:" && protocol !== "postgresql:") {
    throw new RagConfigError("DATABASE_URL must start with postgres:// or postgresql://");
  }
  return raw;
}

/** Reads RAG_ENABLED (default false), and, only when enabled, DATABASE_URL and RAG_TOP_K (default 5). */
export function resolveRagConfig(env: Env = process.env): RagConfig {
  if (!readBoolean(env, "RAG_ENABLED", false)) return { enabled: false };
  return { enabled: true, databaseUrl: readDatabaseUrl(env), topK: readTopK(env) };
}
