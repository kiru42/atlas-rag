/**
 * npm run db:migrate            apply pending migrations
 * npm run db:migrate -- --reset drop everything first (local only)
 */
import { resetDatabase, runMigrations } from "@/lib/db/migrate";

const url = process.env.MIGRATION_DATABASE_URL ?? "postgres://atlas_owner:atlas_owner_local@127.0.0.1:55432/atlas";

async function main() {
  if (process.argv.includes("--reset")) {
    if (process.env.NODE_ENV === "production") throw new Error("--reset is disabled in production");
    await resetDatabase(url);
    console.log("database reset");
  }
  const { applied, skipped } = await runMigrations(url);
  console.log(JSON.stringify({ event: "migrations.done", applied, skipped: skipped.length }));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
