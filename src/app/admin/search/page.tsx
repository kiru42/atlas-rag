import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { principalForEmail } from "@/lib/auth/lookup";
import { tenantContextFor } from "@/lib/auth/principal";
import { requireAdmin } from "@/lib/auth/session";
import { withTenant } from "@/lib/db/tenant";
import { retrieve, type RetrievalStrategy } from "@/lib/retrieval/retrieve";

const STRATEGIES: RetrievalStrategy[] = ["hybrid", "vector", "keyword"];
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

/**
 * Search playground: shows what retrieval returns BEFORE any generation,
 * with the rank in each list and the fused RRF score. "Search as" runs the
 * query with another member's permissions to debug ACL questions ("why
 * can't Bob see this?") — it never widens access beyond that member's.
 */
export default async function SearchPlayground({ searchParams }: PageProps<"/admin/search">) {
  const admin = await requireAdmin();
  const sp = await searchParams;
  const q = one(sp.q)?.trim() ?? "";
  const strategy = (STRATEGIES as string[]).includes(one(sp.strategy) ?? "") ? (one(sp.strategy) as RetrievalStrategy) : "hybrid";
  const members = await withTenant(
    "app",
    tenantContextFor(admin, { adminScreen: true }),
    async ({ client }) =>
      (
        await client.query<{ email: string; groups: string[] }>(
          "SELECT u.email, m.groups FROM organization_members m JOIN users u ON u.id = m.user_id ORDER BY u.email",
        )
      ).rows,
  );
  const asEmail = members.some((m) => m.email === one(sp.as)) ? one(sp.as)! : admin.email;
  const principal = asEmail === admin.email ? admin : await principalForEmail(asEmail);
  const result = q ? await retrieve(principal, q, { strategy, topK: 10 }) : null;

  return (
    <>
      <h1 className="text-2xl font-semibold">Search playground</h1>
      <form className="flex flex-wrap items-end gap-2" data-testid="search-form">
        <Input
          name="q"
          defaultValue={q}
          placeholder="Query, e.g. ERR-DEPLOY-4012"
          className="w-96"
          aria-label="Query"
          data-testid="search-query"
        />
        <select
          name="strategy"
          defaultValue={strategy}
          className="h-8 rounded-md border bg-background px-2 text-sm"
          aria-label="Strategy"
        >
          {STRATEGIES.map((s) => (
            <option key={s}>{s}</option>
          ))}
        </select>
        <select
          name="as"
          defaultValue={asEmail}
          className="h-8 rounded-md border bg-background px-2 text-sm"
          aria-label="Search as"
        >
          {members.map((m) => (
            <option key={m.email} value={m.email}>
              as {m.email} [{m.groups.join(", ") || "no group"}]
            </option>
          ))}
        </select>
        <Button type="submit" data-testid="search-submit">
          Search
        </Button>
      </form>
      {result && (
        <>
          <p className="text-xs text-muted-foreground">
            model <code>{result.modelKey}</code> · embed {Math.round(result.timings.embedMs)} ms · vector{" "}
            {Math.round(result.timings.vectorMs)} ms · keyword {Math.round(result.timings.keywordMs)} ms · total{" "}
            {Math.round(result.timings.totalMs)} ms · permissions of <strong>{principal.email}</strong>
          </p>
          <Table data-testid="search-results">
            <TableHeader>
              <TableRow>
                <TableHead>#</TableHead>
                <TableHead>Document › section</TableHead>
                <TableHead>Vector rank (cos sim)</TableHead>
                <TableHead>Keyword rank (ts_rank)</TableHead>
                <TableHead>RRF</TableHead>
                <TableHead>Excerpt</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {result.chunks.map((c) => (
                <TableRow key={c.chunkId} data-testid="search-result">
                  <TableCell className="tabular-nums">{c.rank}</TableCell>
                  {/* Table cells default to whitespace-nowrap: long text must wrap or it paints over the next column. */}
                  <TableCell className="max-w-64 min-w-40 text-xs whitespace-normal break-words">
                    <span className="font-medium">{c.title}</span>
                    {c.headingPath && <span className="text-muted-foreground"> › {c.headingPath}</span>}
                    {c.language && (
                      <Badge variant="outline" className="ml-1">
                        {c.language}
                      </Badge>
                    )}
                  </TableCell>
                  <TableCell className="tabular-nums text-xs">
                    {c.vectorRank ? `${c.vectorRank} (${c.vectorScore?.toFixed(3)})` : "—"}
                  </TableCell>
                  <TableCell className="tabular-nums text-xs">
                    {c.keywordRank ? `${c.keywordRank} (${c.keywordScore?.toFixed(3)})` : "—"}
                  </TableCell>
                  <TableCell className="tabular-nums text-xs">{c.rrfScore?.toFixed(4) ?? "—"}</TableCell>
                  <TableCell className="max-w-md min-w-64 text-xs whitespace-normal break-words text-muted-foreground">
                    {c.content.slice(0, 220)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {result.chunks.length === 0 && <p className="text-sm">No authorized chunk matches.</p>}
        </>
      )}
    </>
  );
}
