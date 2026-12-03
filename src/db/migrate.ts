/*
 * Versioned SQL migrations: every file in db/migrations/ is applied once, in
 * name order, and recorded in schema_migrations. Applied files are never
 * changed; a schema change is a new file. There are no down migrations.
 */
import { readdir, readFile } from "node:fs/promises";
import type pg from "pg";
import { inTransaction } from "./transaction";

const DIRECTORY = new URL("../../db/migrations/", import.meta.url);

/** Applies the pending migrations, all or none, and returns their names. */
export async function migrate(pool: Pick<pg.Pool, "connect">): Promise<string[]> {
  const files = (await readdir(DIRECTORY)).filter((name) => name.endsWith(".sql")).sort();
  return inTransaction(pool, async (client) => {
    // Processes starting at the same time migrate one after the other.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('schema_migrations', 0))");
    await client.query(
      "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
    );
    const { rows } = await client.query<{ name: string }>("SELECT name FROM schema_migrations");
    const applied = new Set(rows.map((row) => row.name));
    const pending = files.filter((name) => !applied.has(name));
    for (const name of pending) {
      await client.query(await readFile(new URL(name, DIRECTORY), "utf8"));
      await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [name]);
    }
    return pending;
  });
}
