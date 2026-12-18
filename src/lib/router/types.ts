/**
 * Routing types. A question can need several data-access strategies at once
 * ("Compare our travel policy with current sales" → documents + SQL).
 */
import { z } from "zod";

export const routeSchema = z.discriminatedUnion("kind", [
  // Semantic + keyword retrieval over indexed documents.
  z.object({ kind: z.literal("rag") }),
  // Approved, parameterized query over governed views (never free-form SQL).
  z.object({
    kind: z.literal("sql"),
    queryId: z.enum(["sales_by_region_quarter", "sales_by_country_quarter", "operating_margin_by_bu"]),
    params: z.record(z.string(), z.string()),
  }),
  // Live numerical data that must not be indexed (freshness, licensing).
  z.object({
    kind: z.literal("live_api"),
    api: z.literal("fx_rates"),
    params: z.object({ base: z.string().length(3), quote: z.string().length(3), date: z.string().optional() }),
  }),
  // Tool exposed by an MCP server (live Jira search).
  z.object({
    kind: z.literal("mcp"),
    server: z.literal("atlas-tools"),
    tool: z.literal("jira_search_issues"),
    args: z.object({ release: z.string().nullable(), openOnly: z.boolean() }),
  }),
  // Write intents are detected but never executed without human approval.
  z.object({ kind: z.literal("write_action"), action: z.literal("create_jira_issue") }),
]);

export type Route = z.infer<typeof routeSchema>;

export interface RouteDecision {
  routes: Route[];
  method: "deterministic" | "model" | "fallback";
  /** "low" = no specific signal matched; the default RAG route was used. */
  confidence: "high" | "low";
  reasons: string[];
  language: "en" | "fr";
}
