/*
 * Graceful shutdown: stop accepting requests, let running turns finish and be
 * saved, then close the database pools. Bounded, so a hanging turn cannot keep
 * the process alive.
 */
import { describeError } from "../observability/logger";
import type { ChatServer } from "./server";

/** Longer than the default turn budget (OPENAI_TOTAL_TIMEOUT_MS, 20 s). */
export const SHUTDOWN_TIMEOUT_MS = 30_000;

/** Resolves true after a clean shutdown, false if it timed out or closing failed. */
export function createShutdown(
  server: ChatServer,
  closers: readonly (() => Promise<unknown>)[],
  timeoutMs: number = SHUTDOWN_TIMEOUT_MS,
): () => Promise<boolean> {
  async function drainAndClose(): Promise<boolean> {
    // Stops listening and closes idle connections; the callback follows the last connection.
    const closed = new Promise((resolve) => server.close(resolve));
    // Also waits for a turn whose client has gone: it has no connection left but still runs.
    await server.whenIdle();
    // Kept-alive connections of the finished turns would otherwise be waited for.
    setImmediate(() => server.closeIdleConnections());
    await closed;
    await server.whenIdle();
    const results = await Promise.allSettled(closers.map((close) => close()));
    for (const result of results) {
      if (result.status === "rejected") {
        console.error(JSON.stringify({ time: new Date().toISOString(), event: "server.close_failed", ...describeError(result.reason) }));
      }
    }
    return results.every((result) => result.status === "fulfilled");
  }

  let stopped: Promise<boolean> | undefined;
  return () => {
    stopped ??= new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        server.closeAllConnections();
        resolve(false);
      }, timeoutMs);
      void drainAndClose().then((clean) => {
        clearTimeout(timer);
        resolve(clean);
      });
    });
    return stopped;
  };
}
