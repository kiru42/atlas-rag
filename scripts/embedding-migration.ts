/**
 * Zero-downtime embedding model migration (see src/lib/ingestion/embedding-models.ts).
 *
 *   npm run embeddings:migrate -- register --key azure/text-embedding-3-large/3072 --provider azure --deployment text-embedding-3-large --dimensions 3072
 *   npm run embeddings:migrate -- backfill --key azure/text-embedding-3-large/3072     (enqueue re-embedding, all tenants)
 *   npm run embeddings:migrate -- status   --key azure/text-embedding-3-large/3072
 *   npm run embeddings:migrate -- activate --key azure/text-embedding-3-large/3072     (refuses below 100% coverage)
 *
 * Run evaluation (npm run eval:retrieval) on both models before activating.
 */
import { parseArgs } from "node:util";
import pg from "pg";
import { closePools } from "@/lib/db/pool";
import { activateModel, coverage, enqueueReembedding, registerModel } from "@/lib/ingestion/embedding-migration";

const OWNER_URL = process.env.MIGRATION_DATABASE_URL ?? "postgres://atlas_owner:atlas_owner_local@127.0.0.1:55432/atlas";

async function organizations(): Promise<string[]> {
  const c = new pg.Client({ connectionString: OWNER_URL });
  await c.connect();
  try {
    return (await c.query<{ id: string }>("SELECT id FROM organizations ORDER BY slug")).rows.map((r) => r.id);
  } finally {
    await c.end();
  }
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      key: { type: "string" },
      provider: { type: "string" },
      deployment: { type: "string" },
      dimensions: { type: "string" },
      force: { type: "boolean" },
    },
  });
  const [command] = positionals;
  const key = values.key;
  if (!key) throw new Error("--key is required");

  if (command === "register") {
    await registerModel(OWNER_URL, {
      key,
      provider: values.provider as "demo" | "azure",
      deployment: values.deployment ?? key,
      dimensions: Number(values.dimensions),
    });
    console.log(`registered ${key} (building) and created its HNSW index`);
  } else if (command === "backfill") {
    for (const org of await organizations())
      console.log(`${org}: ${await enqueueReembedding(org, key)} re-embedding jobs enqueued`);
  } else if (command === "status") {
    for (const org of await organizations()) console.log(org, await coverage(org, key));
  } else if (command === "activate") {
    for (const org of await organizations()) {
      const c = await coverage(org, key);
      if (c.ratio < 1 && !values.force)
        throw new Error(`organization ${org} is only ${(c.ratio * 100).toFixed(1)}% covered; run backfill and wait`);
    }
    await activateModel(OWNER_URL, key);
    console.log(`${key} is now active; the previous model is retired`);
  } else {
    throw new Error("command must be register | backfill | status | activate");
  }
}

main()
  .catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  })
  .finally(() => closePools());
