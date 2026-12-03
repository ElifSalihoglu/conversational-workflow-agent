/*
 * Basic abuse protection for a local demo: request and authentication limits
 * per client address and a cap on turns running at once. Everything is in
 * memory, per server instance, and reset by a restart.
 */
import type { AuthThrottle } from "../workflow/credentials";

export type Limits = {
  /** Chat requests per client address and window, rejected ones not counted. */
  readonly requestsPerWindow: number;
  readonly requestWindowMs: number;
  /** Failed authentications per client address and window, across all conversations. */
  readonly authFailuresPerWindow: number;
  readonly authWindowMs: number;
  /** Turns running at once, over all clients; each may make several LLM calls. */
  readonly maxConcurrentTurns: number;
};

export const DEFAULT_LIMITS: Limits = {
  requestsPerWindow: 60,
  requestWindowMs: 60_000,
  authFailuresPerWindow: 10,
  authWindowMs: 15 * 60_000,
  maxConcurrentTurns: 8,
};

/** An authentication was needed, but this client has failed too often. */
export class AuthThrottledError extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super("Too many failed authentications");
    this.name = "AuthThrottledError";
  }
}

/** Counts per key in fixed windows that start with a key's first count. */
function createWindowCounter(limit: number, windowMs: number, now: () => number) {
  const windows = new Map<string, { count: number; endsAt: number }>();
  return {
    /** 0 while the key is below the limit, otherwise the seconds until its window ends. */
    retryAfterSeconds(key: string): number {
      const window = windows.get(key);
      if (window === undefined || window.endsAt <= now() || window.count < limit) return 0;
      return Math.ceil((window.endsAt - now()) / 1000);
    },
    add(key: string): void {
      const time = now();
      const window = windows.get(key);
      if (window !== undefined && window.endsAt > time) {
        window.count += 1;
        return;
      }
      // Ended windows are dropped whenever a new one starts, so the map does not grow for ever.
      for (const [other, { endsAt }] of windows) if (endsAt <= time) windows.delete(other);
      windows.set(key, { count: 1, endsAt: time + windowMs });
    },
  };
}

export function createLimiter(overrides: Partial<Limits> = {}, now: () => number = () => performance.now()) {
  const limits = { ...DEFAULT_LIMITS, ...overrides };
  const requests = createWindowCounter(limits.requestsPerWindow, limits.requestWindowMs, now);
  const authFailures = createWindowCounter(limits.authFailuresPerWindow, limits.authWindowMs, now);
  let runningTurns = 0;

  return {
    /** Counts the request and returns 0, or the seconds to wait if the client is over its limit. */
    admitRequest(client: string): number {
      const wait = requests.retryAfterSeconds(client);
      if (wait === 0) requests.add(client);
      return wait;
    },
    authThrottle: (client: string): AuthThrottle => ({
      assertAllowed() {
        const wait = authFailures.retryAfterSeconds(client);
        if (wait > 0) throw new AuthThrottledError(wait);
      },
      recordFailure: () => authFailures.add(client),
    }),
    /** False if the cap is reached; every true must be matched by `endTurn`. */
    startTurn(): boolean {
      if (runningTurns >= limits.maxConcurrentTurns) return false;
      runningTurns += 1;
      return true;
    },
    endTurn(): void {
      runningTurns -= 1;
    },
  };
}
