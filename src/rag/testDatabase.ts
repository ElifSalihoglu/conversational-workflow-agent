/* A temporary schema in a real database, for the integration tests (`npm run test:rag`). */
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";

export function createTestDatabase() {
  const url = process.env.RAG_TEST_DATABASE_URL;
  if (!url) throw new Error("Set RAG_TEST_DATABASE_URL to run the integration tests");
  const schema = `rag_test_${randomUUID().replaceAll("-", "")}`;
  const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema},public` });
  return {
    pool,
    async setup() {
      await pool.query("CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public");
      await pool.query(`CREATE SCHEMA ${schema}`);
      await pool.query(await readFile(fileURLToPath(new URL("../../db/init/001_rag.sql", import.meta.url)), "utf8"));
    },
    async teardown() {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await pool.end();
    },
  };
}
