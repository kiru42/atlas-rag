/**
 * Prepares the e2e database before Playwright starts the servers:
 * create `atlas_e2e` if needed, reset, migrate, seed (real ingestion).
 *   npm run test:e2e   (runs this, then `playwright test`)
 */
import pg from "pg";
import { e2eEnv } from "./env.mts";

async function main() {
  Object.assign(process.env, e2eEnv, { NODE_ENV: "test" });
  const admin = new pg.Client({ connectionString: e2eEnv.MIGRATION_DATABASE_URL!.replace(/\/atlas_e2e$/, "/postgres") });
  await admin.connect();
  const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname = 'atlas_e2e'");
  if (exists.rowCount === 0) await admin.query("CREATE DATABASE atlas_e2e");
  await admin.end();

  const { resetDatabase, runMigrations } = await import("@/lib/db/migrate");
  const { seed } = await import("../../scripts/seed");
  const { closePools } = await import("@/lib/db/pool");
  await resetDatabase(e2eEnv.MIGRATION_DATABASE_URL!);
  await runMigrations(e2eEnv.MIGRATION_DATABASE_URL!);
  await seed();
  await closePools();
  console.log("e2e database ready");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
