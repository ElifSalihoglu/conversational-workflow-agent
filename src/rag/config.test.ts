import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { RagConfigError, resolveRagConfig } from "./config";

const URL_OK = "postgresql://rag:secret@127.0.0.1:5432/rag";

describe("resolveRagConfig", () => {
  it("is disabled by default and ignores other RAG settings", () => {
    assert.deepEqual(resolveRagConfig({}), { enabled: false });
    assert.deepEqual(resolveRagConfig({ RAG_ENABLED: " ", DATABASE_URL: "garbage", RAG_TOP_K: "x" }), {
      enabled: false,
    });
    assert.deepEqual(resolveRagConfig({ RAG_ENABLED: "false" }), { enabled: false });
  });

  it("uses Top-K 5 by default and accepts an override", () => {
    assert.deepEqual(resolveRagConfig({ RAG_ENABLED: "true", DATABASE_URL: URL_OK }), {
      enabled: true,
      databaseUrl: URL_OK,
      topK: 5,
    });
    const config = resolveRagConfig({ RAG_ENABLED: "TRUE", DATABASE_URL: URL_OK, RAG_TOP_K: "8" });
    assert.equal(config.enabled && config.topK, 8);
  });

  it("rejects invalid settings without echoing the database URL", () => {
    const invalid: Record<string, string>[] = [
      { RAG_ENABLED: "yes" },
      { RAG_ENABLED: "true" },
      { RAG_ENABLED: "true", DATABASE_URL: "not a url secret" },
      { RAG_ENABLED: "true", DATABASE_URL: "http://rag:secret@host/db" },
      { RAG_ENABLED: "true", DATABASE_URL: URL_OK, RAG_TOP_K: "0" },
      { RAG_ENABLED: "true", DATABASE_URL: URL_OK, RAG_TOP_K: "21" },
      { RAG_ENABLED: "true", DATABASE_URL: URL_OK, RAG_TOP_K: "2.5" },
    ];
    for (const env of invalid) {
      assert.throws(
        () => resolveRagConfig(env),
        (error) => error instanceof RagConfigError && !error.message.includes("secret"),
        JSON.stringify(env),
      );
    }
  });
});
