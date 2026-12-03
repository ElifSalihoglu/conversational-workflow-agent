import OpenAI from "openai";
import type { EventLogger } from "../observability/logger";

/*
 * Reliability layer shared by the two LLM components: configuration,
 * failure classification and a bounded retry loop.
 *
 * - Every LLM call has a deadline. The deadline can be shared by all calls of
 *   one chat turn (see LlmCallContext), so a router call followed by an
 *   interpreter call cannot each spend a full budget.
 * - Retries are made here and only here: the SDK's own retries are switched
 *   off (maxRetries: 0), so they never stack. Only transient failures are
 *   retried, with bounded exponential backoff and jitter.
 * - Retry hints from the upstream (Retry-After, x-should-retry) can delay or
 *   stop a retry, but never make a permanent failure (authentication, quota,
 *   configuration, unusable output) retryable.
 */

// ---------------------------------------------------------------- configuration

export type LlmConfig = {
  /** Timeout of a single attempt. */
  readonly timeoutMs: number;
  /** Bound on all attempts and waits of one turn (or one call outside a turn). */
  readonly totalTimeoutMs: number;
  /** Total attempts, first try included. 1 disables retries. */
  readonly maxAttempts: number;
};

export const DEFAULT_LLM_CONFIG: LlmConfig = { timeoutMs: 10_000, totalTimeoutMs: 20_000, maxAttempts: 3 };

export class LlmConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LlmConfigError";
  }
}

type Env = Readonly<Record<string, string | undefined>>;

function readInteger(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new LlmConfigError(`${name} must be an integer between ${min} and ${max}, got "${raw}"`);
  }
  return value;
}

/** Reads OPENAI_TIMEOUT_MS, OPENAI_TOTAL_TIMEOUT_MS and OPENAI_MAX_ATTEMPTS; unset or blank means the default. */
export function resolveLlmConfig(env: Env = process.env): LlmConfig {
  const timeoutMs = readInteger(env, "OPENAI_TIMEOUT_MS", DEFAULT_LLM_CONFIG.timeoutMs, 1_000, 120_000);
  const totalTimeoutMs = readInteger(
    env,
    "OPENAI_TOTAL_TIMEOUT_MS",
    DEFAULT_LLM_CONFIG.totalTimeoutMs,
    1_000,
    300_000,
  );
  const maxAttempts = readInteger(env, "OPENAI_MAX_ATTEMPTS", DEFAULT_LLM_CONFIG.maxAttempts, 1, 5);
  if (totalTimeoutMs < timeoutMs) {
    throw new LlmConfigError(
      `OPENAI_TOTAL_TIMEOUT_MS (${totalTimeoutMs}) must not be smaller than OPENAI_TIMEOUT_MS (${timeoutMs})`,
    );
  }
  return { timeoutMs, totalTimeoutMs, maxAttempts };
}

// --------------------------------------------------------------- classification

export const LLM_ERROR_CATEGORIES = [
  "rate_limit",
  "timeout",
  "network",
  "server",
  "quota",
  "authentication",
  "configuration",
  "refusal",
  "incomplete",
  "invalid_output",
  "aborted",
  "unknown",
] as const;

export type LlmErrorCategory = (typeof LLM_ERROR_CATEGORIES)[number];

const TRANSIENT: ReadonlySet<LlmErrorCategory> = new Set(["rate_limit", "timeout", "network", "server"]);

/** Failures that can go away on their own: retried, and reported as "try again" (HTTP 503). */
export const isTransient = (category: LlmErrorCategory): boolean => TRANSIENT.has(category);

const NOT_DEGRADABLE: ReadonlySet<LlmErrorCategory> = new Set([
  "quota",
  "authentication",
  "configuration",
  "aborted",
  "unknown",
]);

/**
 * Failures after which the workflow interpreter may be skipped for one turn.
 * Operator problems (credentials, quota, configuration) and unknown errors are
 * not: they must stay loud instead of looking like "message not understood".
 */
export const isDegradable = (category: LlmErrorCategory): boolean => !NOT_DEGRADABLE.has(category);

/** The call ran past its deadline (the attempt timeout is a plain APIConnectionTimeoutError). */
export class LlmDeadlineError extends Error {
  constructor(message = "LLM deadline exceeded", options?: { cause?: unknown }) {
    super(message, options);
    this.name = "LlmDeadlineError";
  }
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

function statusOf(error: unknown): number | undefined {
  return isObject(error) && typeof error.status === "number" ? error.status : undefined;
}

function headerOf(error: unknown, name: string): string | null {
  const headers = isObject(error) ? error.headers : undefined;
  if (!isObject(headers) || typeof headers.get !== "function") return null;
  const value: unknown = headers.get(name);
  return typeof value === "string" ? value : null;
}

/** Maps an error raised by one LLM request to a category. Pure; never reads messages. */
export function classifyLlmError(error: unknown): LlmErrorCategory {
  if (error instanceof LlmDeadlineError) return "timeout";
  if (error instanceof OpenAI.APIUserAbortError) return "aborted";
  if (error instanceof OpenAI.APIConnectionTimeoutError) return "timeout";
  if (error instanceof OpenAI.APIConnectionError) return "network";
  // Raised while parsing the model's structured output.
  if (error instanceof SyntaxError || (error instanceof Error && /^\$?ZodError$/.test(error.name))) {
    return "invalid_output";
  }
  const status = statusOf(error);
  if (status === undefined) return "unknown";
  if (status === 401 || status === 403) return "authentication";
  if (status === 429) {
    const quota = isObject(error) && (error.code === "insufficient_quota" || error.type === "insufficient_quota");
    return quota ? "quota" : "rate_limit";
  }
  if (status === 408 || status >= 500) return "server";
  if (status === 400 || status === 404 || status === 422) return "configuration";
  return "unknown";
}

/**
 * The category of an error thrown by an LLM component: the one recorded on it,
 * else the classification of its cause. Null for errors that are not LLM failures.
 */
export function llmErrorCategory(error: unknown): LlmErrorCategory | null {
  if (isObject(error) && typeof error.category === "string") {
    const recorded = LLM_ERROR_CATEGORIES.find((category) => category === error.category);
    if (recorded !== undefined) return recorded;
  }
  const cause = error instanceof Error ? error.cause : undefined;
  return cause === undefined ? null : classifyLlmError(cause);
}

/** Wait requested by the upstream (`retry-after-ms`, `retry-after` as seconds or HTTP date), if any. */
export function retryAfterMs(error: unknown, nowEpochMs: number = Date.now()): number | undefined {
  const millis = headerOf(error, "retry-after-ms");
  if (millis !== null && millis.trim() !== "" && Number.isFinite(Number(millis)) && Number(millis) >= 0) {
    return Number(millis);
  }
  const header = headerOf(error, "retry-after");
  if (header === null || header.trim() === "") return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return seconds >= 0 ? seconds * 1000 : undefined;
  const date = Date.parse(header);
  return Number.isNaN(date) ? undefined : Math.max(0, date - nowEpochMs);
}

// ------------------------------------------------------------------- retry loop

const BACKOFF_BASE_MS = 500;
const BACKOFF_CAP_MS = 4_000;
/** A Retry-After above this is not waited for: the call fails and the user can retry. */
export const MAX_RETRY_AFTER_MS = 10_000;
/** No retry is started unless this much of the deadline is left after the wait. */
const MIN_ATTEMPT_MS = 1_000;

/** Exponential backoff with equal jitter: half fixed, half random. `failedAttempts` starts at 1. */
export function backoffMs(failedAttempts: number, random: number): number {
  const ceiling = Math.min(BACKOFF_BASE_MS * 2 ** (failedAttempts - 1), BACKOFF_CAP_MS);
  return ceiling / 2 + random * (ceiling / 2);
}

/** Where a call logs, and the deadline it must respect, passed down the existing call path. */
export type LlmCallContext = {
  readonly log?: EventLogger;
  /**
   * Absolute `performance.now()` time (monotonic clock, not wall-clock time) by which
   * all LLM calls of the turn must be finished.
   */
  readonly deadline?: number;
  /**
   * Receives an answer's text while it is generated. Set only by a caller that
   * checks it before anything is shown; components without customer text ignore it.
   */
  readonly onDraft?: (text: string) => void;
};

/** One shared deadline for every LLM call of a chat turn. */
export function createTurnContext(
  log: EventLogger,
  config: LlmConfig = resolveLlmConfig(),
  nowMs: number = performance.now(),
): LlmCallContext {
  return { log, deadline: nowMs + config.totalTimeoutMs };
}

export type AttemptOptions = {
  /** Aborted at the attempt timeout or the deadline. The operation must pass it to the request. */
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
};

/** Time, sleep and randomness, replaceable in tests. */
export type ReliabilityDeps = {
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly random?: () => number;
};

/** All attempts failed or the budget ran out; `cause` is the last error. */
export class LlmCallFailure extends Error {
  readonly category: LlmErrorCategory;
  /** Attempts actually started. */
  readonly attempts: number;
  /** HTTP status of the last error, if it had one. */
  readonly status: number | null;

  constructor(cause: unknown, category: LlmErrorCategory, attempts: number) {
    super("LLM call failed", { cause });
    this.name = "LlmCallFailure";
    this.category = category;
    this.attempts = attempts;
    this.status = statusOf(cause) ?? null;
  }
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Settles as soon as the signal aborts, even if the operation ignores it, so
 * the deadline holds for the whole async operation (response body and parsing
 * included). A late result of the abandoned operation is discarded.
 */
function raceAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) {
      operation.catch(() => {});
      reject(signal.reason);
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    operation.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** An abort caused by our own timers is reported as a timeout, whatever the SDK raised. */
function normalizeAbort(error: unknown, deadline: AbortSignal, attemptTimedOut: boolean): unknown {
  if (deadline.aborted && !(error instanceof LlmDeadlineError)) return new LlmDeadlineError(undefined, { cause: error });
  if (attemptTimedOut && error instanceof OpenAI.APIUserAbortError) return new OpenAI.APIConnectionTimeoutError();
  return error;
}

/**
 * Runs `operation` with timeouts and retries.
 *
 * Each attempt gets an abort signal that fires at the attempt timeout or the
 * deadline, whichever comes first. A failed attempt is retried only if it is
 * transient, attempts are left, the upstream did not forbid it, and the wait
 * plus a minimum attempt time still fits into the deadline. All timers and
 * abort listeners are released before this function returns or throws.
 */
export async function callWithReliability<T>(
  operation: (attempt: AttemptOptions) => Promise<T>,
  {
    config,
    deadline,
    log,
    component,
    deps = {},
  }: {
    readonly config: LlmConfig;
    readonly deadline?: number | undefined;
    readonly log?: EventLogger | undefined;
    readonly component: string;
    readonly deps?: ReliabilityDeps;
  },
): Promise<{ value: T; attempts: number }> {
  const now = deps.now ?? (() => performance.now());
  const sleep = deps.sleep ?? abortableSleep;
  const random = deps.random ?? Math.random;
  const deadlineAt = deadline ?? now() + config.totalTimeoutMs;

  // Invariant: the deadline signal is aborted only when the clock (not just the
  // timer) says the deadline has passed. Timers can fire a fraction of a
  // millisecond early; on such a wake-up the timer re-arms for what is left.
  // Without this, a call could report the deadline as passed while the shared
  // turn budget still looked non-empty to the next call, which would then send
  // an upstream request.
  const deadlineController = new AbortController();
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  const armDeadline = () => {
    const left = deadlineAt - now();
    if (left <= 0) {
      deadlineController.abort(new LlmDeadlineError());
      return;
    }
    deadlineTimer = setTimeout(armDeadline, Math.ceil(left));
  };
  armDeadline();
  let attempts = 0;
  let lastError: unknown;
  try {
    while (attempts < config.maxAttempts) {
      const remaining = deadlineAt - now();
      if (remaining <= 0 || deadlineController.signal.aborted) {
        lastError ??= new LlmDeadlineError();
        break;
      }
      attempts += 1;
      const timeoutMs = Math.min(config.timeoutMs, remaining);
      const started = now();
      let attemptTimedOut = false;
      const attemptController = new AbortController();
      // An attempt that would run into the deadline is bounded by the deadline
      // signal alone, so there is one cause for it: the deadline.
      const attemptTimer =
        config.timeoutMs < remaining
          ? setTimeout(() => {
              attemptTimedOut = true;
              attemptController.abort(new OpenAI.APIConnectionTimeoutError());
            }, timeoutMs)
          : undefined;
      const onDeadline = () => attemptController.abort(deadlineController.signal.reason);
      deadlineController.signal.addEventListener("abort", onDeadline, { once: true });
      try {
        const value = await raceAbort(operation({ signal: attemptController.signal, timeoutMs }), attemptController.signal);
        return { value, attempts };
      } catch (error) {
        lastError = normalizeAbort(error, deadlineController.signal, attemptTimedOut);
      } finally {
        clearTimeout(attemptTimer);
        deadlineController.signal.removeEventListener("abort", onDeadline);
      }

      const category = classifyLlmError(lastError);
      // Permanent failures are never retried, and no upstream header can change that.
      if (!isTransient(category) || headerOf(lastError, "x-should-retry") === "false") break;
      if (attempts >= config.maxAttempts) break;
      const hinted = retryAfterMs(lastError);
      const delay = Math.max(backoffMs(attempts, random()), hinted ?? 0);
      if ((hinted !== undefined && hinted > MAX_RETRY_AFTER_MS) || delay + MIN_ATTEMPT_MS > deadlineAt - now()) break;
      log?.info("llm.retry", {
        component,
        attempt: attempts,
        category,
        status: statusOf(lastError) ?? null,
        delayMs: Math.round(delay),
        attemptLatencyMs: Math.round(now() - started),
        retryAfterMs: hinted === undefined ? null : Math.round(hinted),
      });
      try {
        await sleep(delay, deadlineController.signal);
      } catch {
        break; // the deadline passed while waiting
      }
    }
    throw new LlmCallFailure(lastError, classifyLlmError(lastError), attempts);
  } finally {
    clearTimeout(deadlineTimer);
    deadlineTimer = undefined;
  }
}
