/* A temporary schema in a real database, for the integration tests (`npm run test:rag`). */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { migrate } from "../db/migrate";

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
      await migrate(pool);
    },
    async teardown() {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await pool.end();
    },
  };
}
