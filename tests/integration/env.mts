/** Environment shared by vitest.config.ts and the integration global setup. */
const pgHost = process.env.TEST_PG_HOSTPORT ?? "127.0.0.1:55432";

export const integrationEnv: Record<string, string> = {
  NODE_ENV: "test",
  AI_MODE: "demo",
  AUTH_MODE: "demo",
  LOG_LEVEL: "error",
  QUEUE_DRIVER: "postgres",
  FX_PROVIDER: "fixture",
  JIRA_MODE: "fixture",
  LOCAL_BLOB_DIR: ".data/test-blobs",
  MIGRATION_DATABASE_URL: `postgres://atlas_owner:atlas_owner_local@${pgHost}/atlas_test`,
  DATABASE_URL: `postgres://atlas_app:atlas_app_local@${pgHost}/atlas_test`,
  WORKER_DATABASE_URL: `postgres://atlas_worker:atlas_worker_local@${pgHost}/atlas_test`,
};
