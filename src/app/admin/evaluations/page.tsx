import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { runRetrievalEvaluationAction } from "@/lib/admin/actions";
import { listEvaluationRuns, type EvaluationRunRow } from "@/lib/admin/queries";
import { requireAdmin } from "@/lib/auth/session";

type Metrics = { precisionAtK?: number; recallAtK?: number; mrr?: number; ndcgAtK?: number; leaks?: number; count?: number };
const f = (x: number | undefined) => (x === undefined ? "—" : x.toFixed(3));

function RetrievalRun({ run }: { run: EvaluationRunRow }) {
  const strategies = Object.entries(run.metrics as Record<string, Metrics>);
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Strategy</TableHead>
          <TableHead>P@{String(run.config.k ?? "k")}</TableHead>
          <TableHead>R@{String(run.config.k ?? "k")}</TableHead>
          <TableHead>MRR</TableHead>
          <TableHead>nDCG@{String(run.config.k ?? "k")}</TableHead>
          <TableHead>Permission leaks</TableHead>
          <TableHead>Scored questions</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {strategies.map(([s, m]) => (
          <TableRow key={s} data-testid="eval-strategy-row">
            <TableCell className="font-medium">{s}</TableCell>
            <TableCell className="tabular-nums">{f(m.precisionAtK)}</TableCell>
            <TableCell className="tabular-nums">{f(m.recallAtK)}</TableCell>
            <TableCell className="tabular-nums">{f(m.mrr)}</TableCell>
            <TableCell className="tabular-nums">{f(m.ndcgAtK)}</TableCell>
            <TableCell className={m.leaks ? "font-semibold text-destructive" : ""}>{m.leaks ?? 0}</TableCell>
            <TableCell className="tabular-nums">{m.count ?? 0}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

function AnswerRun({ run }: { run: EvaluationRunRow }) {
  const rows = run.perQuestion as {
    id: string;
    category: string;
    passed: boolean;
    checks: Record<string, boolean>;
    route: string[];
  }[];
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Question</TableHead>
          <TableHead>Category</TableHead>
          <TableHead>Route</TableHead>
          <TableHead>Result</TableHead>
          <TableHead>Failed checks</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((r) => (
          <TableRow key={r.id}>
            <TableCell>{r.id}</TableCell>
            <TableCell className="text-xs">{r.category}</TableCell>
            <TableCell className="text-xs">{r.route.join(" + ")}</TableCell>
            <TableCell>
              <Badge variant={r.passed ? "secondary" : "destructive"}>{r.passed ? "pass" : "fail"}</Badge>
            </TableCell>
            <TableCell className="text-xs">
              {Object.entries(r.checks)
                .filter(([, ok]) => !ok)
                .map(([c]) => c)
                .join(", ")}
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

export default async function EvaluationsPage() {
  const principal = await requireAdmin();
  const runs = await listEvaluationRuns(principal);
  return (
    <>
      <div className="flex items-center gap-3">
        <h1 className="text-2xl font-semibold">Evaluations</h1>
        <form action={runRetrievalEvaluationAction} className="ml-auto">
          <Button type="submit" data-testid="run-eval">
            Run retrieval evaluation now
          </Button>
        </form>
      </div>
      <p className="text-sm text-muted-foreground">
        Dataset <code>eval/datasets/contoso-v1.json</code>, your organization&apos;s questions only. Answer evaluations run from
        the CLI (<code>npm run eval:answers</code>) because they call the chat model. In DEMO mode these numbers measure this
        repository&apos;s pipeline with a toy embedder — they say nothing about any real model.
      </p>
      {runs.length === 0 && <p className="text-sm">No evaluation run yet.</p>}
      {runs.map((run) => (
        <section key={run.id} className="space-y-2 rounded-lg border p-4" data-testid="eval-run">
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="font-semibold">{run.name}</span>
            <Badge variant="outline">{run.aiMode === "demo" ? "DEMO" : "azure"}</Badge>
            <span className="text-muted-foreground">
              {run.dataset} · {run.startedAt.slice(0, 16).replace("T", " ")} UTC
            </span>
            {run.config.kind === "answers" && (
              <Badge variant="secondary">
                {String((run.metrics as { passed?: number }).passed)}/{String((run.metrics as { questions?: number }).questions)}{" "}
                passed
              </Badge>
            )}
          </div>
          {run.config.kind === "answers" ? <AnswerRun run={run} /> : <RetrievalRun run={run} />}
        </section>
      ))}
    </>
  );
}
