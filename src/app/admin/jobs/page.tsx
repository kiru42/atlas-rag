import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { cancelJobAction, retryJobAction } from "@/lib/admin/actions";
import { listJobs } from "@/lib/admin/queries";
import { requireAdmin } from "@/lib/auth/session";

const STATUSES = ["queued", "running", "completed", "failed", "dead_lettered", "cancelled"] as const;
const variant = (s: string) =>
  s === "completed" ? "secondary" : s === "failed" || s === "dead_lettered" ? "destructive" : "outline";

export default async function JobsPage({ searchParams }: PageProps<"/admin/jobs">) {
  const principal = await requireAdmin();
  const { status } = await searchParams;
  const filter = typeof status === "string" && (STATUSES as readonly string[]).includes(status) ? status : undefined;
  const jobs = await listJobs(principal, filter);

  return (
    <>
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-2xl font-semibold">Ingestion jobs</h1>
        <nav className="flex gap-2 text-sm">
          <Link href="/admin/jobs" className={!filter ? "font-semibold underline" : "hover:underline"}>
            all
          </Link>
          {STATUSES.map((s) => (
            <Link
              key={s}
              href={`/admin/jobs?status=${s}`}
              className={filter === s ? "font-semibold underline" : "hover:underline"}
            >
              {s.replace("_", " ")}
            </Link>
          ))}
        </nav>
        <Link
          href={filter ? `/admin/jobs?status=${filter}` : "/admin/jobs"}
          className="ml-auto text-sm text-muted-foreground hover:underline"
        >
          refresh
        </Link>
      </div>
      <Table data-testid="jobs-table">
        <TableHeader>
          <TableRow>
            <TableHead>Created</TableHead>
            <TableHead>Type</TableHead>
            <TableHead>Target</TableHead>
            <TableHead>Status</TableHead>
            <TableHead>Stage / progress</TableHead>
            <TableHead>Attempts</TableHead>
            <TableHead>Last error</TableHead>
            <TableHead />
          </TableRow>
        </TableHeader>
        <TableBody>
          {jobs.map((j) => (
            <TableRow key={j.id} data-testid="job-row">
              <TableCell className="text-xs tabular-nums">{j.createdAt.slice(0, 19).replace("T", " ")}</TableCell>
              <TableCell className="text-xs">{j.type}</TableCell>
              <TableCell className="max-w-48 truncate text-xs">{j.documentTitle ?? "—"}</TableCell>
              <TableCell>
                <Badge variant={variant(j.status)} data-testid="job-status">
                  {j.status}
                </Badge>
              </TableCell>
              <TableCell className="text-xs">
                {j.stage ?? "—"}
                {Object.keys(j.progress).length > 0 && (
                  <span className="text-muted-foreground"> {JSON.stringify(j.progress)}</span>
                )}
              </TableCell>
              <TableCell className="tabular-nums text-xs">
                {j.attempts}/{j.maxAttempts}
              </TableCell>
              <TableCell className="max-w-64 truncate text-xs text-destructive" title={j.lastError ?? undefined}>
                {j.lastError ?? ""}
              </TableCell>
              <TableCell>
                {(j.status === "failed" || j.status === "dead_lettered" || j.status === "cancelled") && (
                  <form action={retryJobAction}>
                    <input type="hidden" name="jobId" value={j.id} />
                    <Button size="xs" variant="outline" type="submit">
                      Retry
                    </Button>
                  </form>
                )}
                {(j.status === "queued" || j.status === "running") && (
                  <form action={cancelJobAction}>
                    <input type="hidden" name="jobId" value={j.id} />
                    <Button size="xs" variant="ghost" type="submit">
                      Cancel
                    </Button>
                  </form>
                )}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {jobs.length === 0 && <p className="text-sm text-muted-foreground">No jobs.</p>}
    </>
  );
}
