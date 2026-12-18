/**
 * Read models for the admin screens. All queries run as the web role with
 * the admin-screen ACL bypass (tenant isolation still applies via RLS):
 * an admin manages every document of THEIR organization, nothing else.
 */
import "server-only";
import { tenantContextFor, type Principal } from "@/lib/auth/principal";
import { withTenant } from "@/lib/db/tenant";

export interface DashboardStats {
  documents: { active: number; deleted: number; failed: number };
  chunks: number;
  embeddings: { modelKey: string; status: string; count: number }[];
  jobs: Record<string, number>;
  conversations7d: number;
  messages7d: number;
  feedback7d: { up: number; down: number };
  avgLatencyMs7d: number | null;
  abstentionRate7d: number | null;
  invalidCitationRate7d: number | null;
  tokens7d: { prompt: number; completion: number };
  estimatedCostUsd7d: number | null;
}

export async function dashboardStats(principal: Principal): Promise<DashboardStats> {
  return withTenant("app", tenantContextFor(principal, { adminScreen: true }), async ({ client }) => {
    const docs = await client.query<{ status: string; n: number }>(
      "SELECT status, count(*)::int AS n FROM documents GROUP BY status",
    );
    const chunks = await client.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM document_chunks c JOIN documents d ON d.id = c.document_id AND d.current_version_id = c.document_version_id",
    );
    const emb = await client.query<{ key: string; status: string; n: number }>(
      `SELECT m.key, m.status, count(e.chunk_id)::int AS n FROM embedding_models m LEFT JOIN embeddings e ON e.model_key = m.key
       WHERE m.status <> 'retired' GROUP BY m.key, m.status ORDER BY m.status`,
    );
    const jobs = await client.query<{ status: string; n: number }>(
      "SELECT status, count(*)::int AS n FROM ingestion_jobs GROUP BY status",
    );
    const usage = await client.query<{
      conversations: number;
      messages: number;
      latency: number | null;
      abstained: number;
      invalid: number;
      prompt: number;
      completion: number;
      cost: number | null;
    }>(
      `SELECT count(DISTINCT conversation_id)::int AS conversations,
              count(*)::int AS messages,
              avg(latency_ms)::float AS latency,
              count(*) FILTER (WHERE abstained)::int AS abstained,
              count(*) FILTER (WHERE NOT (route->'validation'->>'valid')::boolean)::int AS invalid,
              coalesce(sum(prompt_tokens), 0)::int AS prompt,
              coalesce(sum(completion_tokens), 0)::int AS completion,
              sum(estimated_cost_usd)::float AS cost
       FROM messages WHERE role = 'assistant' AND created_at > now() - interval '7 days'`,
    );
    const fb = await client.query<{ up: number; down: number }>(
      "SELECT count(*) FILTER (WHERE rating = 1)::int AS up, count(*) FILTER (WHERE rating = -1)::int AS down FROM feedback WHERE created_at > now() - interval '7 days'",
    );
    const byStatus = Object.fromEntries(docs.rows.map((r) => [r.status, r.n]));
    const u = usage.rows[0]!;
    return {
      documents: { active: byStatus.active ?? 0, deleted: byStatus.deleted ?? 0, failed: byStatus.failed ?? 0 },
      chunks: chunks.rows[0]!.n,
      embeddings: emb.rows.map((r) => ({ modelKey: r.key, status: r.status, count: r.n })),
      jobs: Object.fromEntries(jobs.rows.map((r) => [r.status, r.n])),
      conversations7d: u.conversations,
      messages7d: u.messages,
      feedback7d: fb.rows[0]!,
      avgLatencyMs7d: u.latency,
      abstentionRate7d: u.messages ? u.abstained / u.messages : null,
      invalidCitationRate7d: u.messages ? u.invalid / u.messages : null,
      tokens7d: { prompt: u.prompt, completion: u.completion },
      estimatedCostUsd7d: u.cost,
    };
  });
}

export interface AdminDocument {
  id: string;
  title: string;
  sourceKind: string;
  mimeType: string;
  status: string;
  language: string | null;
  principals: string[];
  versionNumber: number | null;
  versionStatus: string | null;
  chunks: number;
  /** Error of the latest ingestion job when it ended in failure (the live version, if any, still serves). */
  lastError: string | null;
  updatedAt: string;
}

export async function listDocuments(principal: Principal): Promise<AdminDocument[]> {
  return withTenant("app", tenantContextFor(principal, { adminScreen: true }), async ({ client }) => {
    const r = await client.query<{
      id: string;
      title: string;
      kind: string;
      mime_type: string;
      status: string;
      language: string | null;
      principals: string[] | null;
      version_number: number | null;
      version_status: string | null;
      chunks: number;
      last_error: string | null;
      updated_at: Date;
    }>(
      `SELECT d.id, d.title, s.kind, d.mime_type, d.status, d.language,
              (SELECT array_agg(p.principal ORDER BY p.principal) FROM document_permissions p WHERE p.document_id = d.id) AS principals,
              v.version_number, v.status AS version_status,
              (SELECT count(*)::int FROM document_chunks c WHERE c.document_version_id = d.current_version_id) AS chunks,
              CASE WHEN j.status IN ('failed', 'dead_lettered') THEN j.last_error END AS last_error,
              d.updated_at
       FROM documents d
       JOIN data_sources s ON s.id = d.data_source_id
       LEFT JOIN document_versions v ON v.id = d.current_version_id
       LEFT JOIN LATERAL (
         SELECT status, last_error FROM ingestion_jobs
          WHERE document_id = d.id AND type = 'ingest_document' ORDER BY created_at DESC LIMIT 1
       ) j ON true
       ORDER BY d.updated_at DESC LIMIT 500`,
    );
    return r.rows.map((x) => ({
      id: x.id,
      title: x.title,
      sourceKind: x.kind,
      mimeType: x.mime_type,
      status: x.status,
      language: x.language,
      principals: x.principals ?? [],
      versionNumber: x.version_number,
      versionStatus: x.version_status,
      chunks: x.chunks,
      lastError: x.last_error,
      updatedAt: x.updated_at.toISOString(),
    }));
  });
}

export interface AdminJob {
  id: string;
  type: string;
  status: string;
  stage: string | null;
  attempts: number;
  maxAttempts: number;
  lastError: string | null;
  progress: Record<string, unknown>;
  documentTitle: string | null;
  createdAt: string;
  finishedAt: string | null;
}

export async function listJobs(principal: Principal, status?: string): Promise<AdminJob[]> {
  return withTenant("app", tenantContextFor(principal, { adminScreen: true }), async ({ client }) => {
    const r = await client.query<{
      id: string;
      type: string;
      status: string;
      stage: string | null;
      attempts: number;
      max_attempts: number;
      last_error: string | null;
      progress: Record<string, unknown>;
      title: string | null;
      created_at: Date;
      finished_at: Date | null;
    }>(
      `SELECT j.id, j.type, j.status, j.stage, j.attempts, j.max_attempts, j.last_error, j.progress, d.title, j.created_at, j.finished_at
       FROM ingestion_jobs j LEFT JOIN documents d ON d.id = j.document_id
       WHERE ($1::text IS NULL OR j.status = $1)
       ORDER BY j.created_at DESC LIMIT 200`,
      [status ?? null],
    );
    return r.rows.map((x) => ({
      id: x.id,
      type: x.type,
      status: x.status,
      stage: x.stage,
      attempts: x.attempts,
      maxAttempts: x.max_attempts,
      lastError: x.last_error,
      progress: x.progress,
      documentTitle: x.title,
      createdAt: x.created_at.toISOString(),
      finishedAt: x.finished_at?.toISOString() ?? null,
    }));
  });
}

export interface EvaluationRunRow {
  id: string;
  name: string;
  dataset: string;
  aiMode: string;
  config: Record<string, unknown>;
  metrics: Record<string, unknown>;
  perQuestion: Record<string, unknown>[];
  status: string;
  startedAt: string;
}

export async function listEvaluationRuns(principal: Principal): Promise<EvaluationRunRow[]> {
  return withTenant("app", tenantContextFor(principal, { adminScreen: true }), async ({ client }) => {
    const r = await client.query<{
      id: string;
      name: string;
      dataset: string;
      ai_mode: string;
      config: Record<string, unknown>;
      metrics: Record<string, unknown>;
      per_question: Record<string, unknown>[];
      status: string;
      started_at: Date;
    }>(
      "SELECT id, name, dataset, ai_mode, config, metrics, per_question, status, started_at FROM evaluation_runs ORDER BY started_at DESC LIMIT 20",
    );
    return r.rows.map((x) => ({
      id: x.id,
      name: x.name,
      dataset: x.dataset,
      aiMode: x.ai_mode,
      config: x.config,
      metrics: x.metrics,
      perQuestion: x.per_question,
      status: x.status,
      startedAt: x.started_at.toISOString(),
    }));
  });
}
