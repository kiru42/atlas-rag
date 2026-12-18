/**
 * Runtime configuration, validated once with Zod.
 *
 * Two orthogonal switches:
 *   AI_MODE   = demo  → deterministic local fixtures, clearly labelled DEMO.
 *             = azure → Microsoft Foundry / Azure OpenAI deployments.
 *   AUTH_MODE = demo  → seeded users, one-click login (local only).
 *             = entra → Microsoft Entra ID (OIDC) via Auth.js.
 * There is no silent fallback: azure mode without its settings fails fast.
 */
import { z } from "zod";

const bool = z
  .enum(["true", "false", "1", "0", ""])
  .optional()
  .transform((v) => v === "true" || v === "1");

const optionalNumber = z.coerce.number().positive().optional();

const schema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    AI_MODE: z.enum(["demo", "azure"]).default("demo"),
    AUTH_MODE: z.enum(["demo", "entra"]).default("demo"),
    // Demo login must be explicitly allowed in production builds (docker compose
    // sets it for the local stack). Never set it in a real deployment.
    ALLOW_DEMO_AUTH: bool,

    DATABASE_URL: z.string().url().default("postgres://atlas_app:atlas_app_local@127.0.0.1:55432/atlas"),
    WORKER_DATABASE_URL: z.string().url().default("postgres://atlas_worker:atlas_worker_local@127.0.0.1:55432/atlas"),
    DATABASE_SSL: bool,
    // Azure: authenticate to PostgreSQL with a Microsoft Entra token from the
    // managed identity instead of a password (see src/lib/db/pool.ts).
    DATABASE_ENTRA_AUTH: bool,

    QUEUE_DRIVER: z.enum(["postgres", "servicebus"]).default("postgres"),
    SERVICE_BUS_FQDN: z.string().optional(), // <namespace>.servicebus.windows.net
    SERVICE_BUS_QUEUE: z.string().default("atlas-ingestion"),
    WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(4),
    WORKER_HEALTH_PORT: z.coerce.number().int().default(3201),

    STORAGE_DRIVER: z.enum(["local", "azure"]).default("local"),
    LOCAL_BLOB_DIR: z.string().default(".data/blobs"),
    AZURE_STORAGE_ACCOUNT_URL: z.string().url().optional(), // https://<account>.blob.core.windows.net
    AZURE_STORAGE_CONTAINER: z.string().default("documents"),

    // Microsoft Foundry / Azure OpenAI (OpenAI v1-compatible endpoint), e.g.
    // https://<resource>.openai.azure.com/openai/v1
    AZURE_OPENAI_BASE_URL: z.string().url().optional(),
    // Local development only. In Azure the managed identity is used.
    AZURE_OPENAI_API_KEY: z.string().optional(),
    AZURE_OPENAI_CHAT_DEPLOYMENT: z.string().optional(),
    // Underlying model of that deployment (e.g. gpt-5.4-mini). Deployment
    // names are arbitrary, so the AI SDK cannot infer capabilities from them:
    // with the model id it knows, e.g., that reasoning models reject
    // `temperature` and count reasoning tokens in maxOutputTokens.
    AZURE_OPENAI_CHAT_MODEL: z.string().optional(),
    AZURE_OPENAI_ROUTER_DEPLOYMENT: z.string().optional(),
    AZURE_OPENAI_EMBEDDING_DEPLOYMENT: z.string().optional(),
    AZURE_OPENAI_EMBEDDING_DIMENSIONS: z.coerce.number().int().positive().default(1536),
    CHAT_CONTEXT_WINDOW: z.coerce.number().int().positive().default(128_000),
    // Includes reasoning tokens for reasoning models: keep headroom.
    CHAT_MAX_OUTPUT_TOKENS: z.coerce.number().int().positive().default(4_000),
    ROUTER_MODE: z.enum(["deterministic", "hybrid"]).default("deterministic"),

    // Prices are deployment- and contract-specific: provide your own (USD per
    // 1M tokens). When unset, cost is reported as unknown, never guessed.
    PRICE_CHAT_INPUT_PER_1M_USD: optionalNumber,
    PRICE_CHAT_OUTPUT_PER_1M_USD: optionalNumber,
    PRICE_EMBEDDING_PER_1M_USD: optionalNumber,

    FX_PROVIDER: z.enum(["fixture", "frankfurter"]).default("fixture"),
    JIRA_MODE: z.enum(["fixture", "live"]).default("fixture"),
    JIRA_BASE_URL: z.string().url().optional(),
    JIRA_EMAIL: z.string().optional(),
    JIRA_API_TOKEN: z.string().optional(),
    JIRA_PROJECT_KEY: z.string().default("ATL"),

    AUTH_SECRET: z.string().optional(),
    AUTH_MICROSOFT_ENTRA_ID_ID: z.string().optional(),
    AUTH_MICROSOFT_ENTRA_ID_SECRET: z.string().optional(),
    AUTH_MICROSOFT_ENTRA_ID_ISSUER: z.string().url().optional(),

    LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
    // Off by default: logs and traces carry identifiers and counts, not text.
    LOG_CONTENT: bool,
  })
  .superRefine((c, ctx) => {
    if (c.AI_MODE === "azure") {
      for (const key of ["AZURE_OPENAI_BASE_URL", "AZURE_OPENAI_CHAT_DEPLOYMENT", "AZURE_OPENAI_EMBEDDING_DEPLOYMENT"] as const) {
        if (!c[key]) ctx.addIssue({ code: "custom", path: [key], message: `${key} is required when AI_MODE=azure` });
      }
    }
    if (c.AUTH_MODE === "entra") {
      for (const key of ["AUTH_MICROSOFT_ENTRA_ID_ID", "AUTH_MICROSOFT_ENTRA_ID_ISSUER"] as const) {
        if (!c[key]) ctx.addIssue({ code: "custom", path: [key], message: `${key} is required when AUTH_MODE=entra` });
      }
    }
    if (c.QUEUE_DRIVER === "servicebus" && !c.SERVICE_BUS_FQDN) {
      ctx.addIssue({
        code: "custom",
        path: ["SERVICE_BUS_FQDN"],
        message: "SERVICE_BUS_FQDN is required when QUEUE_DRIVER=servicebus",
      });
    }
    if (c.STORAGE_DRIVER === "azure" && !c.AZURE_STORAGE_ACCOUNT_URL) {
      ctx.addIssue({
        code: "custom",
        path: ["AZURE_STORAGE_ACCOUNT_URL"],
        message: "AZURE_STORAGE_ACCOUNT_URL is required when STORAGE_DRIVER=azure",
      });
    }
  });

export type AppConfig = z.infer<typeof schema>;

let cached: AppConfig | undefined;

/** Parsed lazily so `next build` does not need runtime secrets. */
export function getConfig(): AppConfig {
  cached ??= schema.parse(process.env);
  return cached;
}

/** Test helper. */
export function resetConfigForTests(): void {
  cached = undefined;
}
