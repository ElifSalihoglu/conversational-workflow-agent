import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { describe, it } from "node:test";
import OpenAI from "openai";
import type { EventLogger, LogFields } from "../observability/logger";
import {
  DEFAULT_LLM_CONFIG,
  LlmCallFailure,
  LlmConfigError,
  LlmDeadlineError,
  MAX_RETRY_AFTER_MS,
  backoffMs,
  callWithReliability,
  classifyLlmError,
  createTurnContext,
  isDegradable,
  isTransient,
  llmErrorCategory,
  resolveLlmConfig,
  retryAfterMs,
  type AttemptOptions,
  type LlmConfig,
  type LlmErrorCategory,
} from "./reliability";

/** A real SDK error, built offline. */
function sdkError(status: number, headers: Record<string, string> = {}, error: Record<string, unknown> = {}): Error {
  return OpenAI.APIError.generate(status, { error: { message: "upstream detail", ...error } }, undefined, new Headers(headers));
}

/** Fake time: `sleep` advances the clock instead of waiting. */
function fakeTime(start = 0) {
  let t = start;
  const slept: number[] = [];
  return {
    slept,
    advance: (ms: number) => {
      t += ms;
    },
    deps: {
      now: () => t,
      sleep: async (ms: number) => {
        slept.push(ms);
        t += ms;
      },
      random: () => 0,
    },
  };
}

const CONFIG: LlmConfig = { timeoutMs: 10_000, totalTimeoutMs: 20_000, maxAttempts: 3 };

/** Operation that fails with the given errors in turn, then succeeds. */
function failing(errors: readonly unknown[]) {
  let calls = 0;
  const seen: AttemptOptions[] = [];
  return {
    get calls() {
      return calls;
    },
    seen,
    run: async (attempt: AttemptOptions) => {
      seen.push(attempt);
      const error = errors[calls];
      calls += 1;
      if (error !== undefined) throw error;
      return "ok";
    },
  };
}

function recordingLog() {
  const events: { event: string; fields: LogFields }[] = [];
  const log: EventLogger = {
    info: (event, fields = {}) => events.push({ event, fields }),
    error: (event, fields = {}) => events.push({ event, fields }),
  };
  return { events, log };
}

const timeoutResources = () => process.getActiveResourcesInfo().filter((name) => name === "Timeout").length;

describe("resolveLlmConfig", () => {
  it("defaults to 10 s per attempt, 20 s in total and 3 attempts", () => {
    assert.deepEqual(DEFAULT_LLM_CONFIG, { timeoutMs: 10_000, totalTimeoutMs: 20_000, maxAttempts: 3 });
    assert.deepEqual(resolveLlmConfig({}), DEFAULT_LLM_CONFIG);
  });

  it("treats blank values as unset and reads overrides", () => {
    assert.deepEqual(resolveLlmConfig({ OPENAI_TIMEOUT_MS: "  ", OPENAI_MAX_ATTEMPTS: "" }), DEFAULT_LLM_CONFIG);
    assert.deepEqual(
      resolveLlmConfig({ OPENAI_TIMEOUT_MS: "5000", OPENAI_TOTAL_TIMEOUT_MS: "12000", OPENAI_MAX_ATTEMPTS: "1" }),
      { timeoutMs: 5000, totalTimeoutMs: 12_000, maxAttempts: 1 },
    );
  });

  it("rejects invalid values and names the variable", () => {
    const cases: [Record<string, string>, string][] = [
      [{ OPENAI_TIMEOUT_MS: "abc" }, "OPENAI_TIMEOUT_MS"],
      [{ OPENAI_TIMEOUT_MS: "1.5" }, "OPENAI_TIMEOUT_MS"],
      [{ OPENAI_TIMEOUT_MS: "-5" }, "OPENAI_TIMEOUT_MS"],
      [{ OPENAI_TIMEOUT_MS: "999" }, "OPENAI_TIMEOUT_MS"],
      [{ OPENAI_TIMEOUT_MS: "120001", OPENAI_TOTAL_TIMEOUT_MS: "300000" }, "OPENAI_TIMEOUT_MS"],
      [{ OPENAI_TOTAL_TIMEOUT_MS: "300001" }, "OPENAI_TOTAL_TIMEOUT_MS"],
      [{ OPENAI_MAX_ATTEMPTS: "0" }, "OPENAI_MAX_ATTEMPTS"],
      [{ OPENAI_MAX_ATTEMPTS: "6" }, "OPENAI_MAX_ATTEMPTS"],
      [{ OPENAI_TIMEOUT_MS: "30000" }, "OPENAI_TOTAL_TIMEOUT_MS"], // total (default 20 s) below the attempt timeout
    ];
    for (const [env, name] of cases) {
      assert.throws(() => resolveLlmConfig(env), (error: unknown) => error instanceof LlmConfigError && error.message.includes(name), JSON.stringify(env));
    }
  });
});

describe("classifyLlmError", () => {
  const cases: [string, unknown, LlmErrorCategory][] = [
    ["429 rate limit", sdkError(429), "rate_limit"],
    ["429 insufficient quota (code)", sdkError(429, {}, { code: "insufficient_quota" }), "quota"],
    ["429 insufficient quota (type)", sdkError(429, {}, { type: "insufficient_quota" }), "quota"],
    ["401", sdkError(401), "authentication"],
    ["403", sdkError(403), "authentication"],
    ["400 (for example invalid parameters)", sdkError(400), "configuration"],
    ["404 (for example unknown model)", sdkError(404), "configuration"],
    ["422", sdkError(422), "configuration"],
    ["408", sdkError(408), "server"],
    ["500", sdkError(500), "server"],
    ["503", sdkError(503), "server"],
    ["409 is not retried", sdkError(409), "unknown"],
    ["connection timeout", new OpenAI.APIConnectionTimeoutError(), "timeout"],
    ["connection error", new OpenAI.APIConnectionError({ message: "reset" }), "network"],
    ["user abort", new OpenAI.APIUserAbortError(), "aborted"],
    ["deadline", new LlmDeadlineError(), "timeout"],
    ["unparsable output", new SyntaxError("Unexpected token"), "invalid_output"],
    ["schema mismatch", Object.assign(new Error("bad"), { name: "ZodError" }), "invalid_output"],
    ["plain error", new Error("boom"), "unknown"],
    ["non-error", "boom", "unknown"],
    ["duck-typed 401", Object.assign(new Error("x"), { status: 401 }), "authentication"],
  ];
  for (const [name, error, expected] of cases) {
    it(`${name} → ${expected}`, () => assert.equal(classifyLlmError(error), expected));
  }

  it("defines which categories are transient and degradable", () => {
    const transient = ["rate_limit", "timeout", "network", "server"] as const;
    for (const category of transient) assert.ok(isTransient(category) && isDegradable(category), category);
    for (const category of ["quota", "authentication", "configuration", "unknown", "aborted"] as const) {
      assert.ok(!isTransient(category) && !isDegradable(category), category);
    }
    for (const category of ["refusal", "incomplete", "invalid_output"] as const) {
      assert.ok(!isTransient(category) && isDegradable(category), category);
    }
  });

  it("reads the category recorded on an error, else classifies its cause", () => {
    assert.equal(llmErrorCategory(Object.assign(new Error("x"), { category: "refusal" })), "refusal");
    assert.equal(llmErrorCategory(new Error("x", { cause: sdkError(503) })), "server");
    assert.equal(llmErrorCategory(Object.assign(new Error("x"), { category: "made-up" })), null);
    assert.equal(llmErrorCategory(new Error("no cause")), null);
  });
});

describe("retryAfterMs", () => {
  it("reads retry-after-ms, seconds and HTTP dates", () => {
    assert.equal(retryAfterMs(sdkError(429, { "retry-after-ms": "1500" })), 1500);
    assert.equal(retryAfterMs(sdkError(429, { "retry-after": "3" })), 3000);
    assert.equal(retryAfterMs(sdkError(429, { "retry-after-ms": "200", "retry-after": "9" })), 200);
    const now = Date.parse("2026-01-01T00:00:00Z");
    assert.equal(retryAfterMs(sdkError(429, { "retry-after": "Thu, 01 Jan 2026 00:00:07 GMT" }), now), 7000);
    assert.equal(retryAfterMs(sdkError(429, { "retry-after": "Thu, 01 Jan 2025 00:00:07 GMT" }), now), 0);
  });

  it("ignores missing, negative and unparsable values", () => {
    assert.equal(retryAfterMs(sdkError(429)), undefined);
    assert.equal(retryAfterMs(sdkError(429, { "retry-after": "-4" })), undefined);
    assert.equal(retryAfterMs(sdkError(429, { "retry-after": "soon" })), undefined);
    assert.equal(retryAfterMs(new Error("no headers")), undefined);
  });
});

describe("backoffMs", () => {
  it("doubles from 500 ms up to 4 s with equal jitter", () => {
    assert.deepEqual([backoffMs(1, 0), backoffMs(1, 1)], [250, 500]);
    assert.deepEqual([backoffMs(2, 0), backoffMs(2, 1)], [500, 1000]);
    assert.deepEqual([backoffMs(3, 0), backoffMs(3, 1)], [1000, 2000]);
    assert.deepEqual([backoffMs(4, 0), backoffMs(4, 1)], [2000, 4000]);
    assert.deepEqual([backoffMs(9, 0), backoffMs(9, 1)], [2000, 4000]);
  });
});

describe("callWithReliability: retries", () => {
  const run = (op: ReturnType<typeof failing>, time = fakeTime(), config = CONFIG, extra: { deadline?: number } = {}) =>
    callWithReliability(op.run, { config, component: "test", deps: time.deps, ...extra });

  it("returns the value of a first successful attempt without waiting", async () => {
    const time = fakeTime();
    const op = failing([]);
    assert.deepEqual(await run(op, time), { value: "ok", attempts: 1 });
    assert.deepEqual(time.slept, []);
  });

  it("retries a transient failure after a bounded, jittered wait", async () => {
    const time = fakeTime();
    const op = failing([sdkError(503)]);
    assert.deepEqual(await run(op, time), { value: "ok", attempts: 2 });
    assert.deepEqual(time.slept, [250]); // random() = 0 → lower jitter bound
  });

  it("gives up after the configured attempts and reports the last error as cause", async () => {
    const time = fakeTime();
    const last = sdkError(429);
    const op = failing([sdkError(429), sdkError(429), last]);
    await assert.rejects(run(op, time), (error: unknown) => {
      assert.ok(error instanceof LlmCallFailure);
      assert.equal(error.category, "rate_limit");
      assert.equal(error.attempts, 3);
      assert.equal(error.status, 429);
      assert.equal(error.cause, last);
      return true;
    });
    assert.equal(op.calls, 3);
    assert.equal(time.slept.length, 2);
  });

  it("makes a single attempt when maxAttempts is 1", async () => {
    const op = failing([sdkError(503)]);
    await assert.rejects(run(op, fakeTime(), { ...CONFIG, maxAttempts: 1 }), (e: unknown) => e instanceof LlmCallFailure && e.attempts === 1);
  });

  it("never retries permanent failures, whatever the headers say", async () => {
    const permanent: [string, Error][] = [
      ["401", sdkError(401, { "x-should-retry": "true" })],
      ["403", sdkError(403, { "retry-after-ms": "10" })],
      ["400", sdkError(400, { "x-should-retry": "true" })],
      ["404", sdkError(404, { "x-should-retry": "true", "retry-after": "1" })],
      ["quota", sdkError(429, { "x-should-retry": "true", "retry-after-ms": "10" }, { code: "insufficient_quota" })],
      ["unparsable output", new SyntaxError("x")],
      ["unknown", new Error("boom")],
    ];
    for (const [name, error] of permanent) {
      const op = failing([error]);
      await assert.rejects(run(op), (e: unknown) => e instanceof LlmCallFailure && e.attempts === 1 && e.cause === error, name);
      assert.equal(op.calls, 1, name);
    }
  });

  it("respects x-should-retry: false even for a transient failure", async () => {
    const op = failing([sdkError(503, { "x-should-retry": "false" })]);
    await assert.rejects(run(op), (e: unknown) => e instanceof LlmCallFailure && e.attempts === 1);
  });

  it("waits at least as long as Retry-After asks", async () => {
    const time = fakeTime();
    await run(failing([sdkError(429, { "retry-after-ms": "2500" })]), time);
    assert.deepEqual(time.slept, [2500]);
    const time2 = fakeTime();
    await run(failing([sdkError(429, { "retry-after": "3" })]), time2);
    assert.deepEqual(time2.slept, [3000]);
  });

  it("fails fast instead of waiting for a Retry-After above the limit", async () => {
    const time = fakeTime();
    const op = failing([sdkError(429, { "retry-after": String(MAX_RETRY_AFTER_MS / 1000 + 1) })]);
    await assert.rejects(run(op, time), (e: unknown) => e instanceof LlmCallFailure && e.category === "rate_limit" && e.attempts === 1);
    assert.deepEqual(time.slept, []);
  });

  it("does not start a retry that cannot finish inside the deadline", async () => {
    const time = fakeTime();
    // 250 ms wait + 1 s minimum attempt time do not fit into the 1.2 s left.
    await assert.rejects(run(failing([sdkError(503)]), time, CONFIG, { deadline: 1200 }), (e: unknown) => e instanceof LlmCallFailure && e.attempts === 1);
    assert.deepEqual(time.slept, []);
    // A Retry-After that fits the limit but not the remaining budget.
    await assert.rejects(
      run(failing([sdkError(429, { "retry-after-ms": "9000" })]), fakeTime(), CONFIG, { deadline: 5000 }),
      (e: unknown) => e instanceof LlmCallFailure && e.attempts === 1,
    );
  });

  it("limits each attempt to the time left in the deadline", async () => {
    const time = fakeTime();
    const op = failing([sdkError(503)]);
    await run(op, time, CONFIG, { deadline: 14_000 });
    assert.equal(op.seen[0]?.timeoutMs, 10_000);
    assert.equal(op.seen[1]?.timeoutMs, 10_000); // 13 750 ms left after the 250 ms wait: the attempt timeout is the limit
    const op2 = failing([sdkError(503)]);
    await run(op2, fakeTime(), CONFIG, { deadline: 4000 });
    assert.equal(op2.seen[0]?.timeoutMs, 4000);
  });

  it("retries a timed-out attempt (real timers) and succeeds on the next one", async () => {
    let calls = 0;
    const result = await callWithReliability(
      async ({ signal }) => {
        calls += 1;
        if (calls === 1) {
          // Honours the signal, like a real request: rejects when aborted.
          await new Promise((_, reject) => signal.addEventListener("abort", () => reject(new OpenAI.APIUserAbortError())));
        }
        return "ok";
      },
      { config: { timeoutMs: 30, totalTimeoutMs: 5000, maxAttempts: 2 }, component: "test", deps: { random: () => 0 } },
    );
    assert.deepEqual(result, { value: "ok", attempts: 2 });
  });
});

describe("callWithReliability: deadline and cancellation", () => {
  it("reports an attempt timeout as a timeout, even if the operation ignores the signal", async () => {
    const started = performance.now();
    await assert.rejects(
      callWithReliability(() => new Promise<never>(() => {}), {
        config: { timeoutMs: 40, totalTimeoutMs: 100, maxAttempts: 3 },
        component: "test",
      }),
      (error: unknown) => {
        assert.ok(error instanceof LlmCallFailure);
        assert.equal(error.category, "timeout");
        assert.ok(error.cause instanceof OpenAI.APIConnectionTimeoutError);
        return true;
      },
    );
    assert.ok(performance.now() - started < 1000);
  });

  it("enforces the deadline for the whole operation, including a hanging response body", async () => {
    const started = performance.now();
    await assert.rejects(
      callWithReliability(() => new Promise<never>(() => {}), {
        config: { timeoutMs: 10_000, totalTimeoutMs: 20_000, maxAttempts: 3 },
        deadline: performance.now() + 60,
        component: "test",
      }),
      (error: unknown) => {
        assert.ok(error instanceof LlmCallFailure);
        assert.equal(error.category, "timeout");
        assert.ok(error.cause instanceof LlmDeadlineError);
        assert.equal(error.attempts, 1);
        return true;
      },
    );
    assert.ok(performance.now() - started < 1000, "returned at the deadline, not at the attempt timeout");
  });

  it("aborts the request signal at the deadline so the request is cancelled", async () => {
    let aborted = false;
    await assert.rejects(
      callWithReliability(
        ({ signal }) =>
          new Promise<never>((_, reject) =>
            signal.addEventListener("abort", () => {
              aborted = true;
              reject(new OpenAI.APIUserAbortError());
            }),
          ),
        { config: CONFIG, deadline: performance.now() + 40, component: "test" },
      ),
      (error: unknown) => error instanceof LlmCallFailure && error.cause instanceof LlmDeadlineError,
    );
    assert.ok(aborted);
  });

  it("stops waiting for a retry when the deadline passes during the wait", async () => {
    let calls = 0;
    let waited = false;
    const started = performance.now();
    await assert.rejects(
      callWithReliability(
        async () => {
          calls += 1;
          throw sdkError(503);
        },
        {
          config: CONFIG,
          // Room for the backoff (500 ms) plus the 1 s minimum, so a wait starts, but the deadline passes during it.
          deadline: performance.now() + 1600,
          component: "test",
          deps: {
            random: () => 1,
            sleep: (_ms, signal) =>
              new Promise((_, reject) => {
                waited = true;
                signal.addEventListener("abort", () => reject(signal.reason));
              }),
          },
        },
      ),
      (error: unknown) => error instanceof LlmCallFailure && error.category === "server" && error.attempts === 1,
    );
    assert.equal(calls, 1);
    assert.ok(waited, "a retry wait was started and then interrupted by the deadline");
    assert.ok(performance.now() - started < 4000);
  });

  it("does not start a call whose deadline has already passed (shared turn deadline)", async () => {
    let calls = 0;
    const context = createTurnContext({ info() {}, error() {} }, { timeoutMs: 1000, totalTimeoutMs: 1000, maxAttempts: 3 }, performance.now() - 5000);
    await assert.rejects(
      callWithReliability(async () => (calls += 1), { config: CONFIG, deadline: context.deadline, component: "test" }),
      (error: unknown) => {
        assert.ok(error instanceof LlmCallFailure);
        assert.equal(error.category, "timeout");
        assert.equal(error.attempts, 0);
        assert.ok(error.cause instanceof LlmDeadlineError);
        return true;
      },
    );
    assert.equal(calls, 0);
  });

  it("gives every call of a turn the same absolute deadline", () => {
    const log: EventLogger = { info() {}, error() {} };
    const context = createTurnContext(log, { timeoutMs: 1000, totalTimeoutMs: 20_000, maxAttempts: 3 }, 1000);
    assert.equal(context.deadline, 21_000);
    assert.equal(context.log, log);
  });

  it("releases timers and abort listeners after success, failure and deadline", async () => {
    const before = timeoutResources();
    const signals: AbortSignal[] = [];
    const grab = async ({ signal }: AttemptOptions) => {
      signals.push(signal);
      return "ok";
    };
    await callWithReliability(grab, { config: CONFIG, component: "test" });
    await assert.rejects(
      callWithReliability(
        async ({ signal }) => {
          signals.push(signal);
          throw sdkError(401);
        },
        { config: CONFIG, component: "test" },
      ),
    );
    await assert.rejects(
      callWithReliability(
        ({ signal }) => {
          signals.push(signal);
          return new Promise<never>(() => {});
        },
        { config: CONFIG, deadline: performance.now() + 30, component: "test" },
      ),
    );
    await assert.rejects(
      callWithReliability(
        async ({ signal }) => {
          signals.push(signal);
          throw sdkError(503);
        },
        { config: CONFIG, component: "test", deps: { random: () => 0, sleep: async () => {} } },
      ),
    );
    for (const signal of signals) {
      assert.equal(getEventListeners(signal, "abort").length, 0, "no abort listener left on an attempt signal");
    }
    assert.equal(timeoutResources(), before, "no timer left running");
  });

  it("logs retries with primitive, non-sensitive fields only", async () => {
    const { events, log } = recordingLog();
    const secret = "sk-secret-in-error-message";
    const error = sdkError(429, { "retry-after-ms": "300" }, { message: secret });
    await callWithReliability(failing([error]).run, { config: CONFIG, component: "router", log, deps: fakeTime().deps });
    assert.equal(events.length, 1);
    assert.equal(events[0]?.event, "llm.retry");
    assert.deepEqual(events[0]?.fields, {
      component: "router",
      attempt: 1,
      category: "rate_limit",
      status: 429,
      delayMs: 300,
      attemptLatencyMs: 0,
      retryAfterMs: 300,
    });
    assert.ok(!JSON.stringify(events).includes(secret));
  });
});

describe("callWithReliability: deadline consistency", () => {
  /** A clock that runs at half speed, so a real timer always fires "early" relative to it. */
  function slowClock() {
    const t0 = performance.now();
    return { t0, now: () => t0 + (performance.now() - t0) * 0.5 };
  }

  it("never reports the deadline as passed before the clock says so, and the next call agrees", async () => {
    const { t0, now } = slowClock();
    const deadline = t0 + 30;
    let abortedWhileBudgetLeft = false;
    await assert.rejects(
      callWithReliability(
        ({ signal }) => {
          signal.addEventListener("abort", () => {
            if (now() < deadline) abortedWhileBudgetLeft = true;
          });
          return new Promise<never>(() => {});
        },
        { config: CONFIG, deadline, component: "test", deps: { now } },
      ),
      (error: unknown) => error instanceof LlmCallFailure && error.category === "timeout" && error.cause instanceof LlmDeadlineError,
    );
    assert.equal(abortedWhileBudgetLeft, false, "the deadline signal fired before the clock reached the deadline");
    assert.ok(now() >= deadline, "the call returned only after the deadline had passed");

    // The same turn's next call sees an expired budget and must not send a request.
    let calls = 0;
    await assert.rejects(
      callWithReliability(async () => (calls += 1), { config: CONFIG, deadline, component: "test", deps: { now } }),
      (error: unknown) => error instanceof LlmCallFailure && error.attempts === 0 && error.category === "timeout",
    );
    assert.equal(calls, 0, "no upstream request after the turn's deadline");
  });

  it("does not start an attempt when the deadline signal is already aborted or the budget is zero", async () => {
    let calls = 0;
    for (const deadline of [performance.now(), performance.now() - 1]) {
      await assert.rejects(
        callWithReliability(async () => (calls += 1), { config: CONFIG, deadline, component: "test" }),
        (error: unknown) => error instanceof LlmCallFailure && error.attempts === 0,
      );
    }
    assert.equal(calls, 0);
  });
});

describe("callWithReliability: abandoned operations", () => {
  /** Fails the test run if an unhandled rejection occurs while `body` and a grace period run. */
  async function expectNoUnhandledRejection(body: () => Promise<void>, graceMs = 150): Promise<void> {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      await body();
      await new Promise((resolve) => setTimeout(resolve, graceMs));
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
    assert.deepEqual(unhandled, [], "no unhandled rejection");
  }

  it("ignores a late rejection of an attempt that did not honour its signal", async () => {
    const { events, log } = recordingLog();
    let calls = 0;
    await expectNoUnhandledRejection(async () => {
      await assert.rejects(
        callWithReliability(
          () => {
            calls += 1;
            return new Promise<never>((_, reject) => setTimeout(() => reject(sdkError(503)), 90));
          },
          { config: { timeoutMs: 20, totalTimeoutMs: 200, maxAttempts: 1 }, component: "test", log },
        ),
        (error: unknown) => error instanceof LlmCallFailure && error.category === "timeout",
      );
    });
    assert.equal(calls, 1, "the late failure did not cause another attempt");
    assert.deepEqual(events, [], "and was not logged");
  });

  it("ignores a late success of an abandoned attempt: the call's result is the later attempt's", async () => {
    let calls = 0;
    await expectNoUnhandledRejection(async () => {
      const result = await callWithReliability(
        () => {
          calls += 1;
          if (calls === 1) return new Promise<string>((resolve) => setTimeout(() => resolve("late"), 120)); // ignores the signal
          return Promise.resolve("fresh");
        },
        { config: { timeoutMs: 20, totalTimeoutMs: 5000, maxAttempts: 2 }, component: "test", deps: { random: () => 0 } },
      );
      assert.deepEqual(result, { value: "fresh", attempts: 2 });
    });
    assert.equal(calls, 2);
  });

  it("ignores a late result that arrives after the deadline failure was reported", async () => {
    let calls = 0;
    await expectNoUnhandledRejection(async () => {
      await assert.rejects(
        callWithReliability(
          () => {
            calls += 1;
            return new Promise<string>((resolve) => setTimeout(() => resolve("too late"), 80));
          },
          { config: CONFIG, deadline: performance.now() + 30, component: "test" },
        ),
        (error: unknown) => error instanceof LlmCallFailure && error.cause instanceof LlmDeadlineError,
      );
    });
    assert.equal(calls, 1);
  });
});

describe("clocks", () => {
  it("measures budgets with the monotonic clock: a jump of the wall clock changes nothing", async () => {
    const realNow = Date.now();
    const originalNow = Date.now;
    Date.now = () => realNow + 3_600_000;
    try {
      const time = fakeTime();
      const result = await callWithReliability(failing([sdkError(503)]).run, { config: CONFIG, component: "test", deps: time.deps });
      assert.equal(result.attempts, 2, "retries behave the same");
      let calls = 0;
      await callWithReliability(async () => (calls += 1), { config: CONFIG, component: "test" });
      assert.equal(calls, 1, "a fresh call still gets its full budget");
    } finally {
      Date.now = originalNow;
    }
  });

  it("converts an HTTP-date Retry-After against the wall clock into a relative wait", async () => {
    const header = "Thu, 01 Jan 2026 00:00:10 GMT";
    const originalNow = Date.now;
    Date.now = () => Date.parse(header) - 3000;
    try {
      const time = fakeTime();
      await callWithReliability(failing([sdkError(429, { "retry-after": header })]).run, {
        config: CONFIG,
        component: "test",
        deps: time.deps,
      });
      assert.deepEqual(time.slept, [3000], "the wait is the difference to the wall clock, applied on the monotonic budget");
    } finally {
      Date.now = originalNow;
    }
  });
});
