/**
 * Executes a catalog query for an authorized principal and turns the rows
 * into evidence with deterministic summaries.
 *
 * Backend: the local governed views (PostgreSQL) by default; Snowflake when
 * SQL_TOOL_BACKEND=snowflake (credentials required).
 */
import type { EvidenceItem } from "@/lib/ai/types";
import { tenantContextFor, type Principal } from "@/lib/auth/principal";
import { withTenant } from "@/lib/db/tenant";
import { withSpan } from "@/lib/telemetry/tracing";
import { resolveSecret } from "@/lib/connectors/secrets";
import { SQL_CATALOG, previousQuarter, type SqlQueryId } from "./catalog";
import { runSnowflakeStatement } from "./snowflake";

export class ToolAuthorizationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolAuthorizationError";
  }
}

export function canRunQuery(principal: Principal, id: SqlQueryId): boolean {
  return principal.role === "admin" || SQL_CATALOG[id].allowedGroups.some((g) => principal.groups.includes(g));
}

const money = (v: number) => `EUR ${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const pct = (v: number) => `${v >= 0 ? "+" : ""}${v.toFixed(1)}%`;

type Row = Record<string, unknown>;

async function fetchRows(
  principal: Principal,
  id: SqlQueryId,
  params: Record<string, string>,
): Promise<{ rows: Row[]; backend: string }> {
  const entry = SQL_CATALOG[id];
  const parsed = entry.params.parse(params) as never;
  if (process.env.SQL_TOOL_BACKEND === "snowflake") {
    const q = entry.snowflake(parsed);
    const config = JSON.parse(await resolveSecret(process.env.SNOWFLAKE_SECRET_REF ?? "env:SNOWFLAKE_CONFIG_JSON"));
    return { rows: await runSnowflakeStatement(config, q.statement, q.bindings), backend: "snowflake" };
  }
  const q = entry.postgres(parsed);
  const rows = await withTenant("app", tenantContextFor(principal), async ({ client }) => {
    await client.query("SET LOCAL statement_timeout = '5s'");
    return (await client.query(q.text, q.values)).rows as Row[];
  });
  return { rows, backend: "postgres-governed-views" };
}

function summarize(id: SqlQueryId, params: Record<string, string>, rows: Row[]): string[] {
  if (rows.length === 0)
    return [`No data is available for ${params.quarter}${params.region ? ` in region ${params.region}` : ""}.`];
  if (id === "sales_by_region_quarter") {
    const cur = rows.find((r) => r.fiscal_quarter === params.quarter);
    const prev = rows.find((r) => r.fiscal_quarter === previousQuarter(params.quarter!));
    if (!cur) return [`No data is available for ${params.quarter} in region ${params.region}.`];
    const c = Number(cur.revenue_eur);
    const lines = [`${params.region} revenue for ${params.quarter} was ${money(c)} across ${cur.countries} countries.`];
    if (prev)
      lines.push(
        `Compared with ${prev.fiscal_quarter} (${money(Number(prev.revenue_eur))}), this is a change of ${pct((c / Number(prev.revenue_eur) - 1) * 100)}.`,
      );
    return lines;
  }
  if (id === "sales_by_country_quarter") {
    return rows.map((r) => `${r.country} revenue for ${r.fiscal_quarter} was ${money(Number(r.revenue_eur))}.`);
  }
  return rows.map((r) => {
    const rev = Number(r.revenue_eur);
    const inc = Number(r.operating_income_eur);
    return `${r.business_unit} had revenue of ${money(rev)} and operating income of ${money(inc)} in ${r.fiscal_quarter}, an operating margin of ${((inc / rev) * 100).toFixed(1)}%.`;
  });
}

function table(rows: Row[]): string {
  if (rows.length === 0) return "";
  const cols = Object.keys(rows[0]!).filter((c) => c !== "refreshed_at");
  return [
    `| ${cols.join(" | ")} |`,
    `| ${cols.map(() => "---").join(" | ")} |`,
    ...rows.map((r) => `| ${cols.map((c) => String(r[c])).join(" | ")} |`),
  ].join("\n");
}

export async function runSqlTool(
  principal: Principal,
  id: SqlQueryId,
  params: Record<string, string>,
  ordinal: number,
): Promise<EvidenceItem> {
  if (!canRunQuery(principal, id)) {
    throw new ToolAuthorizationError(
      `You are not authorized to query "${id}" (allowed groups: ${SQL_CATALOG[id].allowedGroups.join(", ")}).`,
    );
  }
  return withSpan("atlas.tool.sql", { "atlas.tool.query_id": id }, async (span) => {
    const { rows, backend } = await fetchRows(principal, id, params);
    span.setAttributes({ "atlas.tool.rows": rows.length, "atlas.tool.backend": backend });
    const refreshed = rows
      .map((r) => r.refreshed_at)
      .filter(Boolean)
      .map((d) => new Date(d as string).toISOString())
      .sort()
      .at(-1);
    return {
      ordinal,
      kind: "tool",
      toolName: `sql:${id}`,
      label: `Governed query "${id}" (${Object.entries(params)
        .map(([k, v]) => `${k}=${v}`)
        .join(", ")})`,
      content: `${summarize(id, params, rows).join(" ")}\n\n${table(rows)}`.trim(),
      asOf: refreshed,
    };
  });
}
