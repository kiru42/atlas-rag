import { describe, expect, it } from "vitest";
import { routeDeterministic } from "@/lib/router/rules";

// Fixed clock: 18 December 2026 → "last quarter" is 2026-Q3.
const now = new Date("2026-12-18T10:00:00Z");
const kinds = (q: string) => routeDeterministic(q, { now }).routes.map((r) => r.kind);

describe("deterministic query router", () => {
  it("routes policy questions to document RAG", () => {
    const d = routeDeterministic("What is our remote work policy?", { now });
    expect(d.routes).toEqual([{ kind: "rag" }]);
    expect(d.confidence).toBe("high"); // "policy" is an explicit document signal
  });

  it("falls back to RAG with low confidence when nothing matches", () => {
    const d = routeDeterministic("How do I get a parking badge?", { now });
    expect(d.routes).toEqual([{ kind: "rag" }]);
    expect(d.confidence).toBe("low"); // candidate for the optional model router
  });

  it("routes sales questions to the governed SQL tool with a resolved period", () => {
    const d = routeDeterministic("What were our European sales last quarter?", { now });
    expect(d.routes).toEqual([{ kind: "sql", queryId: "sales_by_region_quarter", params: { region: "EU", quarter: "2026-Q3" } }]);
    expect(d.confidence).toBe("high");
  });

  it("understands French sales questions and explicit quarters", () => {
    const d = routeDeterministic("Quelles ont été les ventes en Europe au T2 2026 ?", { now });
    expect(d.language).toBe("fr");
    expect(d.routes).toEqual([{ kind: "sql", queryId: "sales_by_region_quarter", params: { region: "EU", quarter: "2026-Q2" } }]);
  });

  it("routes margin comparisons to the business-unit query", () => {
    const d = routeDeterministic("Compare the operating margins of our business units", { now });
    expect(d.routes).toEqual([{ kind: "sql", queryId: "operating_margin_by_bu", params: { quarter: "2026-Q3" } }]);
  });

  it("routes exchange-rate questions to the live FX API", () => {
    expect(routeDeterministic("What is the current EUR/USD rate?", { now }).routes).toEqual([
      { kind: "live_api", api: "fx_rates", params: { base: "EUR", quote: "USD" } },
    ]);
    expect(routeDeterministic("Quel est le taux de change GBP EUR ?", { now }).routes).toEqual([
      { kind: "live_api", api: "fx_rates", params: { base: "GBP", quote: "EUR" } },
    ]);
  });

  it("routes open-ticket questions to the Jira MCP tool", () => {
    const d = routeDeterministic("Which Jira tickets are open?", { now });
    expect(d.routes).toEqual([
      { kind: "mcp", server: "atlas-tools", tool: "jira_search_issues", args: { release: null, openOnly: true } },
    ]);
  });

  it("combines documents and live Jira for release blockers", () => {
    const d = routeDeterministic("What are the unresolved issues blocking release 2.4?", { now });
    expect(d.routes).toEqual([
      { kind: "rag" },
      { kind: "mcp", server: "atlas-tools", tool: "jira_search_issues", args: { release: "2.4", openOnly: true } },
    ]);
  });

  it("combines RAG and SQL for hybrid questions", () => {
    expect(kinds("Compare our travel policy with current sales in Europe")).toEqual(["rag", "sql"]);
  });

  it("never executes write intents automatically", () => {
    const d = routeDeterministic("Create a Jira issue for the login bug", { now });
    expect(d.routes).toEqual([{ kind: "write_action", action: "create_jira_issue" }]);
  });

  it("explains every decision", () => {
    const d = routeDeterministic("What were our European sales last quarter?", { now });
    expect(d.reasons.length).toBeGreaterThan(0);
    expect(d.method).toBe("deterministic");
  });

  it("resolves 'last quarter' across a year boundary", () => {
    const d = routeDeterministic("EU sales last quarter", { now: new Date("2027-02-01T00:00:00Z") });
    expect(d.routes[0]).toMatchObject({ params: { quarter: "2026-Q4" } });
  });
});
