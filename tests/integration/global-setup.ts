/**
 * Integration test bootstrap: fresh schema in `atlas_test`, then the full seed
 * (identity + real ingestion of the seed corpus through the pipeline).
 */
import { integrationEnv } from "./env.mts";

export default async function setup() {
  Object.assign(process.env, integrationEnv);
  const { resetDatabase, runMigrations } = await import("@/lib/db/migrate");
  const { seed } = await import("../../scripts/seed");
  const { closePools } = await import("@/lib/db/pool");
  await resetDatabase(process.env.MIGRATION_DATABASE_URL!);
  await runMigrations(process.env.MIGRATION_DATABASE_URL!);
  await seed();
  await closePools();
}
