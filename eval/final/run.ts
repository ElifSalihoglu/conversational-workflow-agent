/*
 * Final AI evaluation.
 *
 *   npm run eval:final
 *     Free: validates both datasets and estimates calls, tokens and cost.
 *   npx tsx --env-file=.env eval/final/run.ts --execute --split=calibration
 *   npx tsx --env-file=.env eval/final/run.ts --execute --split=heldout --threshold=0.42
 *     Paid. Options: --suites=routing,rag  --max-cost=0.50 (USD, default).
 *     The rag suite needs RAG_TEST_DATABASE_URL and works in a temporary schema.
 */
import { CALIBRATION } from "./calibration";
import { estimate, loadChunks, validateDatasets } from "./estimate";
import { HELD_OUT } from "./heldout";
import { runLive, SUITES, type Suite } from "./live";
import { TARGETS } from "./metrics";
import type { EvalDataset } from "./types";

const DATASETS = { calibration: CALIBRATION, heldout: HELD_OUT } as const;

function option(args: readonly string[], name: string): string | undefined {
  return args.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
}

function only(dataset: EvalDataset, suites: readonly Suite[]): EvalDataset {
  return Object.fromEntries(SUITES.map((suite) => [suite, suites.includes(suite) ? dataset[suite] : []])) as unknown as EvalDataset;
}

async function main(args: readonly string[]): Promise<void> {
  const known = /^--(execute|split=(calibration|heldout)|suites=.+|threshold=.+|max-cost=.+)$/;
  const unknown = args.filter((arg) => !known.test(arg));
  if (unknown.length > 0) throw new Error(`Unknown argument: ${unknown.join(" ")}`);
  const split = option(args, "split") as keyof typeof DATASETS | undefined;
  const suites = (option(args, "suites")?.split(",") ?? [...SUITES]) as Suite[];
  if (suites.some((suite) => !SUITES.includes(suite))) throw new Error(`--suites accepts ${SUITES.join(", ")}`);

  const chunks = await loadChunks();
  const problems = validateDatasets(DATASETS, chunks);
  if (problems.length > 0) throw new Error(`Dataset problems:\n${problems.join("\n")}`);

  if (!args.includes("--execute")) {
    console.log("Offline check: no API calls are made.\n");
    let calls = 0;
    let usd = 0;
    for (const [name, dataset] of Object.entries(DATASETS)) {
      if (split !== undefined && split !== name) continue;
      const selected = only(dataset, suites);
      const adversarial = Object.values(selected).flat().filter((c) => "adversarial" in c).length;
      console.log(`${name}: ${SUITES.map((suite) => `${suite} ${selected[suite].length}`).join(", ")}; adversarial ${adversarial}; unanswerable ${selected.rag.filter((c) => c.sources.length === 0).length}`);
      const plan = await estimate(selected, chunks);
      console.table(plan.rows.map((row) => ({ ...row, usd: Number(row.usd.toFixed(4)) })));
      console.log(`expected: ${plan.expected.calls} requests, ${plan.expected.inputTokens} input and ${plan.expected.outputTokens} output tokens, ${plan.expected.usd.toFixed(3)} USD`);
      console.log(`ceiling (every retry, full output budgets): ${plan.ceiling.calls} requests, ${plan.ceiling.usd.toFixed(2)} USD\n`);
      calls += plan.expected.calls;
      usd += plan.expected.usd;
    }
    console.log(`One run of each: about ${calls} requests, ${usd.toFixed(3)} USD.`);
    console.log("Targets for the held-out run:");
    console.table(TARGETS);
    return;
  }

  if (split === undefined) throw new Error("--execute needs --split=calibration or --split=heldout");
  const number = (name: string): number | null => {
    const raw = option(args, name);
    if (raw === undefined) return null;
    const value = Number(raw);
    if (!(value >= 0)) throw new Error(`--${name} must be a number`);
    return value;
  };
  const threshold = number("threshold");
  if (!process.env.OPENAI_API_KEY?.trim()) throw new Error("--execute needs OPENAI_API_KEY");
  if (suites.includes("rag")) {
    // Checked before the first paid call.
    if (!process.env.RAG_TEST_DATABASE_URL?.trim()) throw new Error("The rag suite needs RAG_TEST_DATABASE_URL (or leave it out with --suites)");
    if (split === "heldout" && threshold === null) throw new Error("The held-out rag suite needs --threshold from the calibration run");
  }
  const completed = await runLive({ split, dataset: DATASETS[split], suites, threshold, maxCost: number("max-cost") ?? 0.5, chunks });
  if (!completed) process.exitCode = 1;
}

main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Evaluation failed");
  process.exitCode = 1;
});
