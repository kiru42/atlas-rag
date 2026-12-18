/**
 * Drizzle table definitions — a typed *mirror* of db/migrations/*.sql.
 *
 * The SQL files are the source of truth (RLS policies, partial HNSW indexes,
 * generated tsvector columns and SECURITY DEFINER functions are clearer in
 * SQL). Drizzle gives us typed CRUD; vector and full-text queries use native
 * SQL (src/lib/retrieval). tests/integration/schema-drift.test.ts fails if
 * this file and the migrated database disagree on tables or columns.
 */
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  customType,
  integer,
  jsonb,
  numeric,
  pgSchema,
  pgTable,
  primaryKey,
  real,
  smallint,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

/** pgvector `vector` without a fixed dimension (one column, many models). */
export const vector = customType<{ data: number[]; driverData: string }>({
  dataType: () => "vector",
  toDriver: (v) => `[${v.join(",")}]`,
  fromDriver: (v) => JSON.parse(v) as number[],
});
const tsvector = customType<{ data: string }>({ dataType: () => "tsvector" });
const regconfig = customType<{ data: string }>({ dataType: () => "regconfig" });

const ts = (name: string) => timestamp(name, { withTimezone: true });
const id = () => uuid("id").primaryKey().defaultRandom();
const orgId = () => uuid("organization_id").notNull();
const meta = (name = "metadata") => jsonb(name).$type<Record<string, unknown>>().notNull().default({});

export const organizations = pgTable("organizations", {
  id: id(),
  slug: text("slug").notNull().unique(),
  name: text("name").notNull(),
  dataRegion: text("data_region").notNull().default("westeurope"),
  retentionDays: integer("retention_days"),
  settings: meta("settings"),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const users = pgTable("users", {
  id: id(),
  email: text("email").notNull().unique(),
  displayName: text("display_name").notNull(),
  externalId: text("external_id").unique(),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const organizationMembers = pgTable(
  "organization_members",
  {
    organizationId: orgId(),
    userId: uuid("user_id").notNull(),
    role: text("role", { enum: ["admin", "member", "viewer"] }).notNull(),
    groups: text("groups")
      .array()
      .notNull()
      .default(sql`'{}'`),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.organizationId, t.userId] })],
);

export const sourceConnections = pgTable("source_connections", {
  id: id(),
  organizationId: orgId(),
  kind: text("kind", { enum: ["filesystem", "confluence", "sharepoint", "jira", "snowflake", "fx_rates"] }).notNull(),
  name: text("name").notNull(),
  baseUrl: text("base_url"),
  authType: text("auth_type", {
    enum: ["none", "api_token", "oauth_client_credentials", "managed_identity", "key_pair"],
  }).notNull(),
  secretRef: text("secret_ref"),
  status: text("status", { enum: ["untested", "ok", "error"] })
    .notNull()
    .default("untested"),
  lastTestedAt: ts("last_tested_at"),
  lastError: text("last_error"),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const dataSources = pgTable("data_sources", {
  id: id(),
  organizationId: orgId(),
  connectionId: uuid("connection_id"),
  kind: text("kind", { enum: ["upload", "filesystem", "confluence", "sharepoint", "jira"] }).notNull(),
  name: text("name").notNull(),
  scope: meta("scope"),
  ingestionRules: meta("ingestion_rules"),
  defaultPrincipals: text("default_principals")
    .array()
    .notNull()
    .default(sql`'{}'`),
  syncIntervalMinutes: integer("sync_interval_minutes"),
  status: text("status", { enum: ["active", "paused"] })
    .notNull()
    .default("active"),
  lastSyncedAt: ts("last_synced_at"),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const documents = pgTable("documents", {
  id: id(),
  organizationId: orgId(),
  dataSourceId: uuid("data_source_id").notNull(),
  sourceItemId: text("source_item_id").notNull(),
  title: text("title").notNull(),
  sourceUrl: text("source_url"),
  mimeType: text("mime_type").notNull(),
  language: text("language"),
  currentVersionId: uuid("current_version_id"),
  status: text("status", { enum: ["pending", "active", "failed", "deleted"] })
    .notNull()
    .default("pending"),
  metadata: meta(),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
  deletedAt: ts("deleted_at"),
  purgeAfter: ts("purge_after"),
  /** Id of the last full re-enumeration (resync) that saw this item (migration 0007). */
  lastSeenResync: uuid("last_seen_resync"),
});

export const documentVersions = pgTable("document_versions", {
  id: id(),
  organizationId: orgId(),
  documentId: uuid("document_id").notNull(),
  versionNumber: integer("version_number").notNull(),
  rawSha256: text("raw_sha256").notNull(),
  contentSha256: text("content_sha256"),
  sourceVersion: text("source_version"),
  blobUri: text("blob_uri").notNull(),
  extractedText: text("extracted_text"),
  pageCount: integer("page_count"),
  chunkingStrategy: text("chunking_strategy"),
  chunkingConfig: jsonb("chunking_config"),
  status: text("status", { enum: ["processing", "ready", "superseded", "failed"] })
    .notNull()
    .default("processing"),
  error: text("error"),
  createdAt: ts("created_at").notNull().defaultNow(),
  indexedAt: ts("indexed_at"),
});

export const documentPermissions = pgTable("document_permissions", {
  id: id(),
  organizationId: orgId(),
  documentId: uuid("document_id").notNull(),
  principal: text("principal").notNull(),
  permission: text("permission", { enum: ["read"] })
    .notNull()
    .default("read"),
  origin: text("origin", { enum: ["connector", "manual", "default"] })
    .notNull()
    .default("connector"),
  syncedAt: ts("synced_at").notNull().defaultNow(),
});

export const documentChunks = pgTable("document_chunks", {
  id: id(),
  organizationId: orgId(),
  documentId: uuid("document_id").notNull(),
  documentVersionId: uuid("document_version_id").notNull(),
  chunkIndex: integer("chunk_index").notNull(),
  kind: text("kind", { enum: ["leaf", "parent", "child"] })
    .notNull()
    .default("leaf"),
  parentChunkId: uuid("parent_chunk_id"),
  content: text("content").notNull(),
  contentSha256: text("content_sha256").notNull(),
  tokenCount: integer("token_count").notNull(),
  headingPath: text("heading_path").notNull().default(""),
  pageNumber: integer("page_number"),
  startOffset: integer("start_offset").notNull(),
  endOffset: integer("end_offset").notNull(),
  language: text("language"),
  ftsConfig: regconfig("fts_config").notNull().default("simple"),
  tsv: tsvector("tsv").generatedAlwaysAs(sql``),
  metadata: meta(),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const embeddingModels = pgTable("embedding_models", {
  key: text("key").primaryKey(),
  provider: text("provider", { enum: ["demo", "azure"] }).notNull(),
  deployment: text("deployment").notNull(),
  dimensions: integer("dimensions").notNull(),
  status: text("status", { enum: ["building", "active", "retired"] })
    .notNull()
    .default("building"),
  createdAt: ts("created_at").notNull().defaultNow(),
  activatedAt: ts("activated_at"),
});

export const embeddings = pgTable(
  "embeddings",
  {
    chunkId: uuid("chunk_id").notNull(),
    modelKey: text("model_key").notNull(),
    organizationId: orgId(),
    documentId: uuid("document_id").notNull(),
    embedding: vector("embedding").notNull(),
    inputSha256: text("input_sha256").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.chunkId, t.modelKey] })],
);

export const JOB_STATUSES = ["queued", "running", "completed", "failed", "dead_lettered", "cancelled"] as const;
export const JOB_STAGES = ["extracting", "parsing", "chunking", "embedding", "indexing", "syncing", "deleting"] as const;
export const JOB_TYPES = ["ingest_document", "sync_source", "delete_document", "reembed_document"] as const;
export type JobType = (typeof JOB_TYPES)[number];
export type JobStage = (typeof JOB_STAGES)[number];

export const ingestionJobs = pgTable("ingestion_jobs", {
  id: id(),
  organizationId: orgId(),
  type: text("type", { enum: JOB_TYPES }).notNull(),
  documentId: uuid("document_id"),
  dataSourceId: uuid("data_source_id"),
  idempotencyKey: text("idempotency_key").notNull(),
  status: text("status", { enum: JOB_STATUSES }).notNull().default("queued"),
  stage: text("stage", { enum: JOB_STAGES }),
  attempts: integer("attempts").notNull().default(0),
  maxAttempts: integer("max_attempts").notNull().default(5),
  runAfter: ts("run_after").notNull().defaultNow(),
  lockedBy: text("locked_by"),
  lockedAt: ts("locked_at"),
  /** Broker transports: when the wake-up message was sent (migration 0008). */
  publishedAt: ts("published_at"),
  lastError: text("last_error"),
  payload: meta("payload"),
  traceContext: jsonb("trace_context").$type<Record<string, string>>().notNull().default({}),
  progress: meta("progress"),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
  finishedAt: ts("finished_at"),
});

export const synchronizationCursors = pgTable("synchronization_cursors", {
  id: id(),
  organizationId: orgId(),
  dataSourceId: uuid("data_source_id").notNull().unique(),
  cursor: meta("cursor"),
  lastSyncedAt: ts("last_synced_at"),
  lastStatus: text("last_status", { enum: ["ok", "partial", "failed"] }),
  stats: meta("stats"),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

export const conversations = pgTable("conversations", {
  id: id(),
  organizationId: orgId(),
  userId: uuid("user_id").notNull(),
  title: text("title").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
  deletedAt: ts("deleted_at"),
});

export const messages = pgTable("messages", {
  id: id(),
  organizationId: orgId(),
  conversationId: uuid("conversation_id").notNull(),
  role: text("role", { enum: ["user", "assistant"] }).notNull(),
  content: text("content").notNull(),
  route: meta("route"),
  aiMode: text("ai_mode", { enum: ["demo", "azure"] }),
  model: text("model"),
  promptTokens: integer("prompt_tokens"),
  completionTokens: integer("completion_tokens"),
  embeddingTokens: integer("embedding_tokens"),
  latencyMs: integer("latency_ms"),
  retrievalMs: integer("retrieval_ms"),
  estimatedCostUsd: numeric("estimated_cost_usd", { precision: 12, scale: 6 }),
  abstained: boolean("abstained").notNull().default(false),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const messageCitations = pgTable("message_citations", {
  id: id(),
  organizationId: orgId(),
  messageId: uuid("message_id").notNull(),
  ordinal: integer("ordinal").notNull(),
  chunkId: uuid("chunk_id"),
  documentId: uuid("document_id"),
  documentVersionId: uuid("document_version_id"),
  toolName: text("tool_name"),
  label: text("label").notNull(),
  score: real("score"),
  cited: boolean("cited").notNull().default(false),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const feedback = pgTable("feedback", {
  id: id(),
  organizationId: orgId(),
  messageId: uuid("message_id").notNull(),
  userId: uuid("user_id").notNull(),
  rating: smallint("rating").notNull(),
  reason: text("reason", { enum: ["incorrect", "incomplete", "bad_citation", "missing_knowledge", "other"] }),
  comment: text("comment"),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const evaluationRuns = pgTable("evaluation_runs", {
  id: id(),
  organizationId: orgId(),
  name: text("name").notNull(),
  dataset: text("dataset").notNull(),
  aiMode: text("ai_mode", { enum: ["demo", "azure"] }).notNull(),
  config: jsonb("config").$type<Record<string, unknown>>().notNull(),
  metrics: meta("metrics"),
  perQuestion: jsonb("per_question").$type<unknown[]>().notNull().default([]),
  status: text("status", { enum: ["running", "completed", "failed"] })
    .notNull()
    .default("running"),
  startedAt: ts("started_at").notNull().defaultNow(),
  finishedAt: ts("finished_at"),
});

export const auditLogs = pgTable("audit_logs", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  organizationId: orgId(),
  actorUserId: uuid("actor_user_id"),
  actorType: text("actor_type", { enum: ["user", "worker", "system"] })
    .notNull()
    .default("user"),
  action: text("action").notNull(),
  targetType: text("target_type"),
  targetId: text("target_id"),
  details: meta("details"),
  createdAt: ts("created_at").notNull().defaultNow(),
});

const analytics = pgSchema("analytics");

export const financials = analytics.table(
  "financials",
  {
    organizationId: orgId(),
    fiscalQuarter: text("fiscal_quarter").notNull(),
    region: text("region", { enum: ["EU", "NA", "APAC"] }).notNull(),
    country: text("country").notNull(),
    businessUnit: text("business_unit").notNull(),
    revenueEur: numeric("revenue_eur", { precision: 14, scale: 2 }).notNull(),
    operatingIncomeEur: numeric("operating_income_eur", { precision: 14, scale: 2 }).notNull(),
    sourceSystem: text("source_system").notNull().default("erp-fixture"),
    refreshedAt: ts("refreshed_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.organizationId, t.fiscalQuarter, t.country, t.businessUnit] })],
);
