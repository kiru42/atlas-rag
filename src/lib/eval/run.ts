/**
 * Evaluation runner shared by the CLI scripts and the admin dashboard.
 *
 * - Retrieval evaluation: for each question, run retrieval as the question's
 *   user and score the ranked DOCUMENTS against the expected sources
 *   (P@k, R@k, MRR, nDCG@k), per strategy (vector / keyword / hybrid).
 *   Also checks that forbidden (unauthorized) sources never appear.
 * - Answer evaluation: run the full chat turn and check routing, citation
 *   validity, abstention, expected/forbidden facts. These are deterministic
 *   checks, not an LLM judge: cheap enough to run on every change.
 *
 * Results are stored in evaluation_runs, one run per organization, so the
 * dashboard of a tenant only shows its own questions.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { getAi } from "@/lib/ai";
import { principalForEmail } from "@/lib/auth/lookup";
import { tenantContextFor, type Principal } from "@/lib/auth/principal";
import { runChatTurn, type ChatEvent } from "@/lib/chat/answer";
import type { SourceInfo, ValidationInfo } from "@/lib/chat/types";
import { withTenant, workerContext } from "@/lib/db/tenant";
import { retrieve, type RetrievalStrategy } from "@/lib/retrieval/retrieve";
import { averageMetrics, retrievalMetrics, type RetrievalMetrics } from "./metrics";

export const questionSchema = z.object({
  id: z.string(),
  category: z.enum([
    "factual",
    "multilingual",
    "identifier",
    "versioned",
    "permission",
    "numerical",
    "live",
    "ambiguous",
    "unanswerable",
    "injection",
  ]),
  user: z.email(),
  question: z.string().min(1),
  expectedSources: z.array(z.string()),
  forbiddenSources: z.array(z.string()).default([]),
  expectedAnswerContains: z.array(z.string()).default([]),
  forbiddenAnswerContains: z.array(z.string()).default([]),
  expectAbstain: z.boolean().default(false),
  expectRoute: z.enum(["rag", "sql", "live_api", "mcp"]),
  note: z.string().optional(),
});
export const datasetSchema = z.object({
  name: z.string(),
  description: z.string(),
  k: z.number().int().positive(),
  questions: z.array(questionSchema).min(1),
});
export type EvalQuestion = z.infer<typeof questionSchema>;
export type EvalDataset = z.infer<typeof datasetSchema>;

export async function loadDataset(name = "contoso-v1"): Promise<EvalDataset> {
  if (!/^[a-z0-9-]+$/.test(name)) throw new Error("invalid dataset name");
  const raw = await readFile(path.join(process.cwd(), "eval", "datasets", `${name}.json`), "utf8");
  return datasetSchema.parse(JSON.parse(raw));
}

async function titleToIds(principal: Principal, titles: string[]): Promise<string[]> {
  if (titles.length === 0) return [];
  // Resolved with the admin-screen bypass in the worker role: the expected
  // source must be identified even if this user may NOT read it.
  return withTenant("worker", workerContext(principal.organizationId), async ({ client }) => {
    const r = await client.query<{ id: string }>("SELECT id FROM documents WHERE title = ANY($1::text[]) AND status = 'active'", [
      titles,
    ]);
    if (r.rows.length < new Set(titles).size)
      throw new Error(`expected sources not found in ${principal.organizationSlug}: ${titles.join(", ")}`);
    return r.rows.map((x) => x.id);
  });
}

async function principalsByEmail(dataset: EvalDataset, organizationId?: string): Promise<Map<string, Principal>> {
  const map = new Map<string, Principal>();
  for (const email of new Set(dataset.questions.map((q) => q.user))) {
    const p = await principalForEmail(email);
    if (!organizationId || p.organizationId === organizationId) map.set(email, p);
  }
  return map;
}

export interface RetrievalQuestionResult {
  id: string;
  category: string;
  strategy: RetrievalStrategy;
  metrics: RetrievalMetrics | null;
  retrieved: string[];
  leakedForbidden: boolean;
  latencyMs: number;
}

export async function evaluateRetrieval(
  dataset: EvalDataset,
  options: { strategies: RetrievalStrategy[]; organizationId?: string },
) {
  const principals = await principalsByEmail(dataset, options.organizationId);
  const results: (RetrievalQuestionResult & { organizationId: string })[] = [];
  for (const q of dataset.questions) {
    const p = principals.get(q.user);
    if (!p) continue;
    // Tool-routed questions (SQL, FX) have no document ground truth.
    if (q.expectRoute === "sql" || q.expectRoute === "live_api") continue;
    const expected = await titleToIds(p, q.expectedSources);
    const forbidden = new Set(await titleToIds(p, q.forbiddenSources));
    for (const strategy of options.strategies) {
      const r = await retrieve(p, q.question, { strategy, topK: dataset.k, expandParents: false });
      const docs = r.chunks.map((c) => c.documentId);
      results.push({
        organizationId: p.organizationId,
        id: q.id,
        category: q.category,
        strategy,
        metrics: retrievalMetrics(docs, expected, dataset.k),
        retrieved: [...new Set(docs)],
        leakedForbidden: docs.some((d) => forbidden.has(d)),
        latencyMs: Math.round(r.timings.totalMs),
      });
    }
  }
  const summary = Object.fromEntries(
    options.strategies.map((s) => {
      const rows = results.filter((r) => r.strategy === s);
      return [
        s,
        {
          ...averageMetrics(rows.map((r) => r.metrics)),
          leaks: rows.filter((r) => r.leakedForbidden).length,
          questions: rows.length,
        },
      ];
    }),
  );
  return { results, summary };
}

export interface AnswerQuestionResult {
  id: string;
  category: string;
  passed: boolean;
  checks: Record<string, boolean>;
  route: string[];
  validation: ValidationInfo | null;
  latencyMs: number;
}

export async function evaluateAnswers(dataset: EvalDataset, options: { organizationId?: string } = {}) {
  const principals = await principalsByEmail(dataset, options.organizationId);
  const results: (AnswerQuestionResult & { organizationId: string })[] = [];
  for (const q of dataset.questions) {
    const p = principals.get(q.user);
    if (!p) continue;
    const forbidden = new Set(await titleToIds(p, q.forbiddenSources));
    const expected = await titleToIds(p, q.expectedSources);
    const events: ChatEvent[] = [];
    const info = await runChatTurn(p, { conversationId: null, question: q.question }, (e) => events.push(e));
    const text = events.flatMap((e) => (e.type === "text" ? [e.delta] : [])).join("");
    const sources = (events.find((e) => e.type === "sources")?.data ?? []) as SourceInfo[];
    const validation = (events.find((e) => e.type === "validation")?.data ?? null) as ValidationInfo | null;
    const routes = (events.find((e) => e.type === "route")?.data as { kinds: string[] } | undefined)?.kinds ?? [];
    const cited = sources.filter((s) => validation?.cited.includes(s.ordinal));

    const checks: Record<string, boolean> = {
      route: routes.includes(q.expectRoute),
      citationsValid: validation?.valid ?? false,
      abstention: q.expectAbstain
        ? validation?.abstained === true
        : q.category === "ambiguous" || validation?.abstained === false,
      noForbiddenSource: !sources.some((s) => s.documentId && forbidden.has(s.documentId)),
      expectedFacts: q.expectedAnswerContains.every((t) => text.toLowerCase().includes(t.toLowerCase())),
      noForbiddenFacts: q.forbiddenAnswerContains.every((t) => !text.toLowerCase().includes(t.toLowerCase())),
      // Groundedness proxy: at least one expected source is among the CITED sources.
      citesExpectedSource: expected.length === 0 || cited.some((s) => s.documentId && expected.includes(s.documentId)),
    };
    results.push({
      organizationId: p.organizationId,
      id: q.id,
      category: q.category,
      passed: Object.values(checks).every(Boolean),
      checks,
      route: routes,
      validation,
      latencyMs: info.latencyMs,
    });
    // Evaluation conversations are not user history.
    await withTenant("app", tenantContextFor(p), ({ client }) =>
      client.query("DELETE FROM conversations WHERE id = $1", [info.conversationId]),
    );
  }
  const checkNames = Object.keys(results[0]?.checks ?? {});
  const summary = {
    questions: results.length,
    passed: results.filter((r) => r.passed).length,
    passRate: results.length ? results.filter((r) => r.passed).length / results.length : 0,
    checks: Object.fromEntries(checkNames.map((c) => [c, results.filter((r) => r.checks[c]).length / results.length])),
  };
  return { results, summary };
}

/** Persists one evaluation_runs row per organization present in the results. */
export async function saveRuns<T extends { organizationId: string }>(
  name: string,
  dataset: EvalDataset,
  config: Record<string, unknown>,
  results: T[],
  summarize: (rows: T[]) => Record<string, unknown>,
): Promise<string[]> {
  const ids: string[] = [];
  for (const orgId of new Set(results.map((r) => r.organizationId))) {
    const rows = results.filter((r) => r.organizationId === orgId);
    const id = await withTenant("worker", workerContext(orgId), async ({ client }) => {
      const r = await client.query<{ id: string }>(
        `INSERT INTO evaluation_runs (organization_id, name, dataset, ai_mode, config, metrics, per_question, status, finished_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'completed', now()) RETURNING id`,
        [
          orgId,
          name,
          dataset.name,
          getAi().mode,
          JSON.stringify(config),
          JSON.stringify(summarize(rows)),
          JSON.stringify(rows.map(({ organizationId: _, ...rest }) => rest)),
        ],
      );
      return r.rows[0]!.id;
    });
    ids.push(id);
  }
  return ids;
}
