/**
 * Seeds the fictional demo tenants and ingests the seed corpus through the
 * REAL pipeline (filesystem connector → sync → ingest jobs → chunks →
 * embeddings), exactly like the worker would.
 *
 *   npm run db:seed          (idempotent; re-running only syncs changes)
 *
 * Identity rows (organizations, users, memberships, sources) are bootstrap
 * data written with the owner connection: runtime roles cannot create tenants.
 * Contoso and Fabrikam are Microsoft's standard fictional company names.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import pg from "pg";
import { getAi } from "@/lib/ai";
import { closePools } from "@/lib/db/pool";
import { withTenant, workerContext } from "@/lib/db/tenant";
import { insertJob } from "@/lib/queue/jobs";
import { createRunner } from "@/worker/handlers";
import { drainJobs } from "@/worker/drain";

const OWNER_URL = process.env.MIGRATION_DATABASE_URL ?? "postgres://atlas_owner:atlas_owner_local@127.0.0.1:55432/atlas";

export const SEED = {
  organizations: [
    { slug: "contoso", name: "Contoso", retentionDays: 365 },
    { slug: "fabrikam", name: "Fabrikam", retentionDays: 365 },
  ],
  users: [
    { email: "alice@contoso.example", name: "Alice Martin", org: "contoso", role: "admin", groups: ["engineering"] },
    { email: "bob@contoso.example", name: "Bob Nguyen", org: "contoso", role: "member", groups: ["engineering"] },
    { email: "chloe@contoso.example", name: "Chloé Dubois", org: "contoso", role: "member", groups: ["finance"] },
    { email: "hana@contoso.example", name: "Hana Sato", org: "contoso", role: "member", groups: ["hr"] },
    { email: "david@contoso.example", name: "David Roux", org: "contoso", role: "viewer", groups: [] },
    { email: "erin@fabrikam.example", name: "Erin Walsh", org: "fabrikam", role: "admin", groups: ["engineering"] },
  ],
} as const;

async function bootstrapIdentity(owner: pg.Client) {
  const orgIds: Record<string, string> = {};
  for (const o of SEED.organizations) {
    const r = await owner.query<{ id: string }>(
      `INSERT INTO organizations (slug, name, retention_days) VALUES ($1, $2, $3)
       ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
      [o.slug, o.name, o.retentionDays],
    );
    orgIds[o.slug] = r.rows[0]!.id;
  }
  for (const u of SEED.users) {
    const r = await owner.query<{ id: string }>(
      `INSERT INTO users (email, display_name) VALUES ($1, $2) ON CONFLICT (email) DO UPDATE SET display_name = EXCLUDED.display_name RETURNING id`,
      [u.email, u.name],
    );
    await owner.query(
      `INSERT INTO organization_members (organization_id, user_id, role, groups) VALUES ($1, $2, $3, $4)
       ON CONFLICT (organization_id, user_id) DO UPDATE SET role = EXCLUDED.role, groups = EXCLUDED.groups`,
      [orgIds[u.org], r.rows[0]!.id, u.role, u.groups],
    );
  }

  const sources: Record<string, string> = {};
  for (const slug of ["contoso", "fabrikam"]) {
    const org = orgIds[slug]!;
    const conn = await owner.query<{ id: string }>(
      `INSERT INTO source_connections (organization_id, kind, name, auth_type, status) VALUES ($1, 'filesystem', 'Local seed folder', 'none', 'ok')
       ON CONFLICT (organization_id, name) DO UPDATE SET kind = EXCLUDED.kind RETURNING id`,
      [org],
    );
    const ds = await owner.query<{ id: string }>(
      `INSERT INTO data_sources (organization_id, connection_id, kind, name, scope, default_principals, sync_interval_minutes)
       VALUES ($1, $2, 'filesystem', $3, $4, '{org:all}', 60)
       ON CONFLICT (organization_id, name) DO UPDATE SET scope = EXCLUDED.scope RETURNING id`,
      [
        org,
        conn.rows[0]!.id,
        slug === "contoso" ? "Contoso shared drive" : "Fabrikam shared drive",
        JSON.stringify({ root: slug }),
      ],
    );
    sources[slug] = ds.rows[0]!.id;
    await owner.query(
      `INSERT INTO data_sources (organization_id, kind, name, default_principals) VALUES ($1, 'upload', 'Uploads', '{org:all}')
       ON CONFLICT (organization_id, name) DO NOTHING`,
      [org],
    );
  }

  // Credentialed connectors, registered but paused: the admin UI can test them
  // and shows exactly which secret is missing. Nothing here is a real tenant.
  const contoso = orgIds.contoso!;
  const confluence = await owner.query<{ id: string }>(
    `INSERT INTO source_connections (organization_id, kind, name, base_url, auth_type, secret_ref)
     VALUES ($1, 'confluence', 'Confluence Cloud (requires credentials)', 'https://contoso-demo.atlassian.net', 'api_token', 'env:CONFLUENCE_EMAIL_TOKEN')
     ON CONFLICT (organization_id, name) DO UPDATE SET base_url = EXCLUDED.base_url RETURNING id`,
    [contoso],
  );
  await owner.query(
    `INSERT INTO data_sources (organization_id, connection_id, kind, name, scope, default_principals, status)
     VALUES ($1, $2, 'confluence', 'Engineering wiki (ENG space)', '{"spaceKeys":["ENG"]}', '{group:engineering}', 'paused')
     ON CONFLICT (organization_id, name) DO NOTHING`,
    [contoso, confluence.rows[0]!.id],
  );
  const sharepoint = await owner.query<{ id: string }>(
    `INSERT INTO source_connections (organization_id, kind, name, auth_type, secret_ref)
     VALUES ($1, 'sharepoint', 'SharePoint via Microsoft Graph (requires credentials)', 'oauth_client_credentials', 'env:GRAPH_CLIENT_CREDENTIALS')
     ON CONFLICT (organization_id, name) DO UPDATE SET auth_type = EXCLUDED.auth_type RETURNING id`,
    [contoso],
  );
  await owner.query(
    `INSERT INTO data_sources (organization_id, connection_id, kind, name, scope, default_principals, status)
     VALUES ($1, $2, 'sharepoint', 'HR site documents', '{"driveId":"b!replace-with-drive-id"}', '{}', 'paused')
     ON CONFLICT (organization_id, name) DO NOTHING`,
    [contoso, sharepoint.rows[0]!.id],
  );
  return { orgIds, sources };
}

async function loadFinancials(orgId: string) {
  const csv = await readFile(path.resolve("seed/data/financials.csv"), "utf8");
  const rows = csv
    .trim()
    .split("\n")
    .slice(1)
    .map((l) => l.split(","));
  await withTenant("worker", workerContext(orgId), async ({ client }) => {
    await client.query("DELETE FROM analytics.financials WHERE organization_id = $1", [orgId]);
    await client.query(
      `INSERT INTO analytics.financials (organization_id, fiscal_quarter, region, country, business_unit, revenue_eur, operating_income_eur, refreshed_at)
       SELECT $1, q, r, c, b, rev::numeric, inc::numeric, '2026-10-15T06:00:00Z'
       FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[]) AS x(q, r, c, b, rev, inc)`,
      [orgId, ...[0, 1, 2, 3, 4, 5].map((i) => rows.map((r) => r[i]!))],
    );
  });
  return rows.length;
}

export async function seed(): Promise<void> {
  const owner = new pg.Client({ connectionString: OWNER_URL });
  await owner.connect();
  let ids: Awaited<ReturnType<typeof bootstrapIdentity>>;
  try {
    ids = await bootstrapIdentity(owner);
  } finally {
    await owner.end();
  }
  console.log(
    JSON.stringify({
      event: "seed.identity",
      organizations: Object.keys(ids.orgIds).length,
      users: SEED.users.length,
      aiMode: getAi().mode,
      embedder: getAi().embedder.label,
    }),
  );
  console.log(JSON.stringify({ event: "seed.financials", rows: await loadFinancials(ids.orgIds.contoso!) }));

  for (const [slug, dataSourceId] of Object.entries(ids.sources)) {
    const orgId = ids.orgIds[slug]!;
    await withTenant("worker", workerContext(orgId), (tx) =>
      insertJob(tx, {
        organizationId: orgId,
        type: "sync_source",
        dataSourceId,
        idempotencyKey: `seed-sync:${dataSourceId}:${Date.now()}`,
      }),
    );
  }
  const outcomes = await drainJobs(createRunner());
  const summary = outcomes.reduce<Record<string, number>>((acc, o) => ({ ...acc, [o.status]: (acc[o.status] ?? 0) + 1 }), {});
  console.log(JSON.stringify({ event: "seed.ingestion", jobs: outcomes.length, ...summary }));
  const failures = outcomes.filter((o) => o.status !== "completed" && o.status !== "skipped");
  if (failures.length) throw new Error(`seed ingestion had failures: ${JSON.stringify(failures)}`);
}

if (/seed\.(ts|mjs)$/.test(process.argv[1] ?? "")) {
  seed()
    .then(() => closePools())
    .catch(async (error) => {
      console.error(error);
      await closePools();
      process.exit(1);
    });
}
