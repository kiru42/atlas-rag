/** Environment for the Playwright e2e run: same local cluster, dedicated `atlas_e2e` database. */
import { integrationEnv } from "../integration/env.mts";

const toE2e = (url: string) => url.replace(/\/atlas_test$/, "/atlas_e2e");

export const e2ePort = Number(process.env.E2E_PORT ?? 3210);

export const e2eEnv: Record<string, string> = {
  ...integrationEnv,
  NODE_ENV: "production",
  // Demo login in a production build is refused unless explicitly allowed.
  ALLOW_DEMO_AUTH: "true",
  AUTH_SECRET: "e2e-only-not-a-secret-0123456789abcdef",
  AUTH_TRUST_HOST: "true",
  AUTH_URL: `http://127.0.0.1:${e2ePort}`,
  LOCAL_BLOB_DIR: ".data/e2e-blobs",
  WORKER_HEALTH_PORT: String(e2ePort + 1),
  LOG_LEVEL: "warn",
  MIGRATION_DATABASE_URL: toE2e(integrationEnv.MIGRATION_DATABASE_URL!),
  DATABASE_URL: toE2e(integrationEnv.DATABASE_URL!),
  WORKER_DATABASE_URL: toE2e(integrationEnv.WORKER_DATABASE_URL!),
};
