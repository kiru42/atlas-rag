import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { dashboardStats } from "@/lib/admin/queries";
import { getAi } from "@/lib/ai";
import { requireAdmin } from "@/lib/auth/session";

const pct = (x: number | null) => (x === null ? "—" : `${(x * 100).toFixed(1)}%`);

function Stat({ title, value, hint, href }: { title: string; value: string | number; hint?: string; href?: string }) {
  const body = (
    <Card size="sm">
      <CardHeader>
        <CardDescription>{title}</CardDescription>
        <CardTitle className="text-2xl tabular-nums">{value}</CardTitle>
      </CardHeader>
      {hint && <CardContent className="text-xs text-muted-foreground">{hint}</CardContent>}
    </Card>
  );
  return href ? <Link href={href}>{body}</Link> : body;
}

export default async function AdminDashboard() {
  const principal = await requireAdmin();
  const s = await dashboardStats(principal);
  const ai = getAi();
  return (
    <>
      <div>
        <h1 className="text-2xl font-semibold">Dashboard — {principal.organizationName}</h1>
        <p className="text-sm text-muted-foreground">{ai.banner}</p>
      </div>
      <section className="grid grid-cols-2 gap-3 lg:grid-cols-4" data-testid="dashboard-stats">
        <Stat
          title="Active documents"
          value={s.documents.active}
          hint={`${s.documents.deleted} deleted (tombstones), ${s.documents.failed} failed`}
          href="/admin/documents"
        />
        <Stat title="Searchable chunks" value={s.chunks} hint="current versions only" />
        <Stat
          title="Queued / running jobs"
          value={(s.jobs.queued ?? 0) + (s.jobs.running ?? 0)}
          hint={`${s.jobs.dead_lettered ?? 0} dead-lettered, ${s.jobs.failed ?? 0} failed`}
          href="/admin/jobs"
        />
        <Stat title="Answers (7 days)" value={s.messages7d} hint={`${s.conversations7d} conversations`} />
        <Stat title="Avg latency (7 days)" value={s.avgLatencyMs7d === null ? "—" : `${Math.round(s.avgLatencyMs7d)} ms`} />
        <Stat title="Abstention rate" value={pct(s.abstentionRate7d)} hint="answers with no sufficient authorized evidence" />
        <Stat
          title="Invalid citations"
          value={pct(s.invalidCitationRate7d)}
          hint="answers failing server-side citation validation"
        />
        <Stat title="Feedback (7 days)" value={`👍 ${s.feedback7d.up} · 👎 ${s.feedback7d.down}`} />
        <Stat
          title="Model tokens (7 days)"
          value={(s.tokens7d.prompt + s.tokens7d.completion).toLocaleString("en-US")}
          hint={
            ai.mode === "demo"
              ? "DEMO mode: no model is called, so 0 is expected"
              : `${s.tokens7d.prompt.toLocaleString("en-US")} prompt / ${s.tokens7d.completion.toLocaleString("en-US")} completion`
          }
        />
        <Stat
          title="Estimated cost (7 days)"
          value={s.estimatedCostUsd7d === null ? "not configured" : `$${s.estimatedCostUsd7d.toFixed(2)}`}
          hint="from PRICE_*_PER_1M_USD env vars; check your Azure invoice for real costs"
        />
      </section>
      <section>
        <h2 className="mb-2 text-lg font-semibold">Embedding models</h2>
        <ul className="space-y-1 text-sm">
          {s.embeddings.map((m) => (
            <li key={m.modelKey} className="flex items-center gap-2">
              <code>{m.modelKey}</code>
              <Badge variant={m.status === "active" ? "secondary" : "outline"}>{m.status}</Badge>
              <span className="text-muted-foreground">{m.count.toLocaleString("en-US")} vectors</span>
            </li>
          ))}
        </ul>
        <p className="mt-2 text-xs text-muted-foreground">
          Model migrations run from the CLI (<code>npm run embeddings:migrate</code>): register → backfill → activate at 100%
          coverage.
        </p>
      </section>
    </>
  );
}
