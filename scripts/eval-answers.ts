/**
 * Answer evaluation: runs the full chat turn for every question and applies
 * deterministic checks (route, citation validity, abstention, expected and
 * forbidden facts, no unauthorized source, cites an expected source).
 *
 *   npm run eval:answers
 *   npm run eval:answers -- --min-pass-rate 0.9   # CI gate
 *
 * With AI_MODE=azure this calls your Foundry deployments (cost!). With
 * AI_MODE=demo it evaluates the extractive DEMO answerer.
 */
import { parseArgs } from "node:util";
import { getAi } from "@/lib/ai";
import { closePools } from "@/lib/db/pool";
import { evaluateAnswers, loadDataset, saveRuns } from "@/lib/eval/run";

async function main() {
  const { values } = parseArgs({
    options: {
      dataset: { type: "string", default: "contoso-v1" },
      "no-save": { type: "boolean", default: false },
      "min-pass-rate": { type: "string" },
    },
  });
  const dataset = await loadDataset(values.dataset);
  console.log(`${getAi().banner}\ndataset ${dataset.name}\n`);
  const { results, summary } = await evaluateAnswers(dataset);

  for (const r of results) {
    const failed = Object.entries(r.checks)
      .filter(([, ok]) => !ok)
      .map(([c]) => c);
    console.log(
      `${r.passed ? "PASS" : "FAIL"}  ${r.id.padEnd(5)} ${r.category.padEnd(13)} route=${r.route.join("+").padEnd(10)} ${failed.length ? `failed: ${failed.join(", ")}` : ""}`,
    );
  }
  console.log(`\n${summary.passed}/${summary.questions} passed (${(summary.passRate * 100).toFixed(1)}%)`);
  for (const [c, rate] of Object.entries(summary.checks)) console.log(`  ${c.padEnd(20)} ${(rate * 100).toFixed(1)}%`);

  if (!values["no-save"]) {
    const ids = await saveRuns("answers", dataset, { kind: "answers" }, results, (rows) => {
      const r = rows;
      return {
        questions: r.length,
        passed: r.filter((x) => x.passed).length,
        passRate: r.filter((x) => x.passed).length / r.length,
      };
    });
    console.log(`\nsaved evaluation_runs: ${ids.join(", ")}`);
  }
  const min = values["min-pass-rate"] ? Number(values["min-pass-rate"]) : null;
  if (min !== null && summary.passRate < min) {
    console.error(`FAIL: pass rate ${summary.passRate.toFixed(3)} < ${min}`);
    process.exitCode = 1;
  }
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => closePools());
