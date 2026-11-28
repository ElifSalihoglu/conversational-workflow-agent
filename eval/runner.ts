import { NOT_FAQ, type FaqClassification } from "../src/domain/faq";
import { routeMessage } from "../src/llm/router";
import { describeError } from "../src/observability/logger";
import type { FaqEvalCase } from "./faqCases";

/**
 * Evaluates the FAQ decision of the production entry router: a FAQ intent
 * counts as its faqId, every other intent (CHANGE_ABSCHLAG, UNSUPPORTED)
 * as NOT_FAQ, i.e. "no approved FAQ answer is shown".
 */
async function classifyWithRouter(message: string): Promise<FaqClassification> {
  const decision = await routeMessage(message);
  return decision.intent === "FAQ" ? decision.faqId : NOT_FAQ;
}

type CaseResult = FaqEvalCase & {
  /** "ERROR" when the router threw instead of returning a decision. */
  readonly actual: FaqClassification | "ERROR";
  readonly correct: boolean;
  readonly latencyMs: number;
  readonly error?: string;
};

async function runCase(testCase: FaqEvalCase): Promise<CaseResult> {
  const start = performance.now();
  try {
    const actual = await classifyWithRouter(testCase.input);
    const latencyMs = Math.round(performance.now() - start);
    return { ...testCase, actual, correct: actual === testCase.expected, latencyMs };
  } catch (error) {
    const latencyMs = Math.round(performance.now() - start);
    // Safe summary only: upstream messages can contain fragments of the API key.
    const detail = JSON.stringify(describeError(error));
    return { ...testCase, actual: "ERROR", correct: false, latencyMs, error: detail };
  }
}

const percent = (part: number, total: number): string =>
  total === 0 ? "n/a" : `${((part / total) * 100).toFixed(1)}% (${part}/${total})`;

/** Runs the cases sequentially against the real router and prints a report. */
export async function runFaqEval(cases: readonly FaqEvalCase[]): Promise<void> {
  const evalStart = performance.now();
  const results: CaseResult[] = [];
  // Sequential on purpose so per-request latency is not skewed by concurrency.
  for (const testCase of cases) {
    results.push(await runCase(testCase));
  }
  const totalMs = Math.round(performance.now() - evalStart);

  console.table(
    results.map((r, i) => ({
      "#": i + 1,
      input: r.input,
      expected: r.expected,
      actual: r.actual,
      correct: r.correct ? "yes" : "NO",
      ms: r.latencyMs,
    })),
  );

  const correct = results.filter((r) => r.correct).length;
  const notFaqCases = results.filter((r) => r.expected === NOT_FAQ);
  // Errors are not counted as false positives: no FAQ answer would be shown.
  const falsePositives = notFaqCases.filter(
    (r) => r.actual !== NOT_FAQ && r.actual !== "ERROR",
  ).length;
  const avgMs = Math.round(
    results.reduce((sum, r) => sum + r.latencyMs, 0) / results.length,
  );

  console.log(`Accuracy:                  ${percent(correct, results.length)}`);
  console.log(`Unknown false-positive rate: ${percent(falsePositives, notFaqCases.length)}`);
  console.log(`Total evaluation time:     ${totalMs} ms`);
  console.log(`Average request latency:   ${avgMs} ms`);

  const failures = results.filter((r) => !r.correct);
  console.log(failures.length === 0 ? "Failures: none" : "Failures:");
  for (const f of failures) {
    console.log(`- "${f.input}": expected ${f.expected}, got ${f.actual}${f.error ? ` (${f.error})` : ""}`);
  }
}
