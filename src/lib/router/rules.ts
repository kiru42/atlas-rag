/**
 * Deterministic query router.
 *
 * Rules first, model second: keyword/regex rules are free, instant, testable
 * and explainable. They decide whenever a clear signal exists. Only questions
 * with no signal (confidence "low") are candidates for the optional
 * model-based router (./model-router.ts) — and even then the default is RAG.
 *
 * The router decides *where to look*. It never authorizes anything: every
 * tool re-checks the caller's permissions at execution time.
 */
import { detectLanguage } from "@/lib/text/language";
import type { Route, RouteDecision } from "./types";

const WRITE_INTENT = /\b(create|open|file|raise|log|créer|crée|créez|ouvrir|ouvre)\b.{0,40}\b(ticket|issue|jira|bug)s?\b/i;
const FX = /\b(exchange rates?|fx|taux de change|cours (?:de change|du \w+))\b|\b[A-Z]{3}\s?\/\s?[A-Z]{3}\b/i;
const SALES = /\b(sales|revenues?|turnover|ventes?|chiffre d['’]affaires)\b/i;
const MARGIN = /\b(operating margins?|marges? op[ée]rationnelles?|business units?|EBIT)\b/i;
const DOCS = /\b(polic(?:y|ies)|politiques?|proc[ée]dures?|guidelines?|handbook|runbook|charte|r[èe]glement)\b/i;
const JIRA = /\b(jira|tickets?)\b/i;
const OPEN = /\b(open|unresolved|ouverts?|non r[ée]solus?|en cours|blocking|bloquants?)\b/i;
const RELEASE = /\b(?:release|version|livraison)\s+v?(\d+\.\d+(?:\.\d+)?)\b/i;
const ISSUES = /\b(issues?|blockers?|bloquants?|probl[èe]mes?|unresolved|blocking|tickets?)\b/i;

const CURRENCIES = ["EUR", "USD", "GBP", "CHF", "JPY", "CAD", "AUD", "SEK", "NOK", "DKK", "PLN", "CNY"];

const REGIONS: [RegExp, string][] = [
  [/\b(europe|european|eu|europ[ée]en(?:ne)?s?|emea)\b/i, "EU"],
  [/\b(north america|na|am[ée]rique du nord|us|usa|united states|[ée]tats-unis)\b/i, "NA"],
  [/\b(apac|asia|asie)\b/i, "APAC"],
];

function quarterOf(d: Date): { year: number; q: number } {
  return { year: d.getUTCFullYear(), q: Math.floor(d.getUTCMonth() / 3) + 1 };
}
function previousQuarter({ year, q }: { year: number; q: number }) {
  return q === 1 ? { year: year - 1, q: 4 } : { year, q: q - 1 };
}
const fmt = ({ year, q }: { year: number; q: number }) => `${year}-Q${q}`;

/** Resolves the fiscal quarter a question refers to (calendar quarters). */
export function resolveQuarter(question: string, now: Date): { quarter: string; reason: string } {
  const explicit = /\b(?:Q|T)([1-4])\s*[-/ ]?\s*(20\d{2})\b/i.exec(question) ?? null;
  if (explicit) return { quarter: `${explicit[2]}-Q${explicit[1]}`, reason: `explicit quarter "${explicit[0]}"` };
  const iso = /\b(20\d{2})\s*-?\s*Q([1-4])\b/i.exec(question);
  if (iso) return { quarter: `${iso[1]}-Q${iso[2]}`, reason: `explicit quarter "${iso[0]}"` };
  if (/\b(this|current) quarter\b|\bce trimestre\b|\btrimestre en cours\b/i.test(question)) {
    return { quarter: fmt(quarterOf(now)), reason: "current quarter (data may be partial)" };
  }
  const last = fmt(previousQuarter(quarterOf(now)));
  if (/\b(last|previous|prior) quarter\b|\bdernier trimestre\b|\btrimestre (?:dernier|pr[ée]c[ée]dent)\b/i.test(question)) {
    return { quarter: last, reason: `"last quarter" resolved against ${now.toISOString().slice(0, 10)}` };
  }
  return { quarter: last, reason: "no period given: defaulted to the last completed quarter" };
}

function currencyPair(question: string): { base: string; quote: string } {
  const codes = (question.toUpperCase().match(/\b[A-Z]{3}\b/g) ?? []).filter((c) => CURRENCIES.includes(c));
  const [base = "EUR", quote = base === "USD" ? "EUR" : "USD"] = [...new Set(codes)];
  return { base, quote };
}

export function routeDeterministic(question: string, opts: { now: Date }): RouteDecision {
  const language = detectLanguage(question);
  const reasons: string[] = [];
  const routes: Route[] = [];

  if (WRITE_INTENT.test(question)) {
    return {
      routes: [{ kind: "write_action", action: "create_jira_issue" }],
      method: "deterministic",
      confidence: "high",
      reasons: ["write intent detected: requires an explicit, authorized human action"],
      language,
    };
  }

  if (FX.test(question)) {
    const pair = currencyPair(question);
    routes.push({ kind: "live_api", api: "fx_rates", params: pair });
    reasons.push(`exchange-rate question → live FX API (${pair.base}/${pair.quote}); rates are never indexed`);
  }

  const wantsDocs = DOCS.test(question);
  const release = RELEASE.exec(question);
  const releaseIssues = release !== null && ISSUES.test(question);
  if (wantsDocs || releaseIssues) {
    routes.push({ kind: "rag" });
    reasons.push(
      releaseIssues ? `release ${release![1]} → documents (release notes)` : "policy/procedure vocabulary → documents",
    );
  }

  if (MARGIN.test(question)) {
    const { quarter, reason } = resolveQuarter(question, opts.now);
    routes.push({ kind: "sql", queryId: "operating_margin_by_bu", params: { quarter } });
    reasons.push(`margin/business-unit question → governed SQL (operating_margin_by_bu, ${reason})`);
  } else if (SALES.test(question)) {
    const { quarter, reason } = resolveQuarter(question, opts.now);
    const region = REGIONS.find(([re]) => re.test(question))?.[1] ?? "EU";
    routes.push({ kind: "sql", queryId: "sales_by_region_quarter", params: { region, quarter } });
    reasons.push(`sales question → governed SQL (sales_by_region_quarter, region ${region}, ${reason})`);
  }

  if (releaseIssues || (JIRA.test(question) && OPEN.test(question))) {
    routes.push({
      kind: "mcp",
      server: "atlas-tools",
      tool: "jira_search_issues",
      args: { release: releaseIssues ? release![1]! : null, openOnly: true },
    });
    reasons.push("live issue status → Jira via MCP tool (indexed copies may be stale)");
  }

  if (routes.length === 0) {
    return {
      routes: [{ kind: "rag" }],
      method: "deterministic",
      confidence: "low",
      reasons: ["no specific signal: default to document retrieval"],
      language,
    };
  }
  return { routes, method: "deterministic", confidence: "high", reasons, language };
}
