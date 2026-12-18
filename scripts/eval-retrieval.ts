/**
 * Retrieval evaluation: P@k, R@k, MRR, nDCG@k per strategy, plus a leak check
 * for permission-sensitive questions.
 *
 *   npm run eval:retrieval                         # all strategies, contoso-v1
 *   npm run eval:retrieval -- --strategy hybrid --dataset contoso-v1 --no-save
 *   npm run eval:retrieval -- --min-recall 0.8     # CI gate: exit 1 below threshold
 *
 * In DEMO mode the numbers measure the pipeline with a toy embedder: they are
 * regression signals for this repository, not a statement about any model.
 */
import { parseArgs } from "node:util";
import { getAi } from "@/lib/ai";
import { closePools } from "@/lib/db/pool";
import { averageMetrics } from "@/lib/eval/metrics";
import { evaluateRetrieval, loadDataset, saveRuns } from "@/lib/eval/run";
import type { RetrievalStrategy } from "@/lib/retrieval/retrieve";

const fmt = (x: number | undefined) => (x === undefined ? "  —  " : x.toFixed(3));

async function main() {
  const { values } = parseArgs({
    options: {
      dataset: { type: "string", default: "contoso-v1" },
      strategy: { type: "string", multiple: true },
      "no-save": { type: "boolean", default: false },
      "min-recall": { type: "string" },
    },
  });
  const dataset = await loadDataset(values.dataset);
  const strategies = (values.strategy ?? ["vector", "keyword", "hybrid"]) as RetrievalStrategy[];
  console.log(`${getAi().banner}\ndataset ${dataset.name}, k=${dataset.k}\n`);

  const { results, summary } = await evaluateRetrieval(dataset, { strategies });

  console.log("question  category       " + strategies.map((s) => s.padEnd(22)).join(""));
  for (const id of [...new Set(results.map((r) => r.id))]) {
    const rows = results.filter((r) => r.id === id);
    const cells = strategies.map((s) => {
      const r = rows.find((x) => x.strategy === s)!;
      return (
        r.metrics ? `R=${fmt(r.metrics.recallAtK)} MRR=${fmt(r.metrics.mrr)}` : r.leakedForbidden ? "LEAK!" : "n/a (no source)"
      ).padEnd(22);
    });
    console.log(`${id.padEnd(10)}${rows[0]!.category.padEnd(15)}${cells.join("")}`);
  }
  console.log("\nstrategy   P@k    R@k    MRR    nDCG@k  leaks  scored");
  for (const s of strategies) {
    const m = summary[s]!;
    console.log(
      `${s.padEnd(10)} ${fmt(m.precisionAtK)}  ${fmt(m.recallAtK)}  ${fmt(m.mrr)}  ${fmt(m.ndcgAtK)}   ${m.leaks}      ${m.count ?? 0}`,
    );
  }

  if (!values["no-save"]) {
    const ids = await saveRuns(
      `retrieval ${strategies.join("/")}`,
      dataset,
      { kind: "retrieval", strategies, k: dataset.k },
      results,
      (rows) =>
        Object.fromEntries(
          strategies.map((s) => {
            const r = rows.filter((x) => x.strategy === s);
            return [s, { ...averageMetrics(r.map((x) => x.metrics)), leaks: r.filter((x) => x.leakedForbidden).length }];
          }),
        ),
    );
    console.log(`\nsaved evaluation_runs: ${ids.join(", ")}`);
  }

  const leaks = Object.values(summary).reduce((s, m) => s + m.leaks, 0);
  if (leaks > 0) {
    console.error(`FAIL: ${leaks} permission leak(s)`);
    process.exitCode = 1;
  }
  const minRecall = values["min-recall"] ? Number(values["min-recall"]) : null;
  if (minRecall !== null) {
    const hybrid = summary.hybrid ?? Object.values(summary)[0]!;
    if ((hybrid.recallAtK ?? 0) < minRecall) {
      console.error(`FAIL: recall@${dataset.k} ${fmt(hybrid.recallAtK)} < ${minRecall}`);
      process.exitCode = 1;
    }
  }
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => closePools());
