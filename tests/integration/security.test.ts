/**
 * Tenant isolation and document-level security, tested with the REAL runtime
 * roles (atlas_app / atlas_worker), raw SQL included: if the application
 * forgets a filter, the database must still refuse.
 */
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { tenantContextFor } from "@/lib/auth/principal";
import { getPool } from "@/lib/db/pool";
import { withTenant, type Tx } from "@/lib/db/tenant";
import { getQueryEmbedder } from "@/lib/ingestion/embedding-models";
import { retrieve } from "@/lib/retrieval/retrieve";
import { keywordSearch, vectorSearch } from "@/lib/retrieval/sql";
import { documentIdByTitle, ownerQuery, principal } from "./helpers";

afterAll(async () => {
  // restore the seed ACL possibly modified by the revocation test
  const id = await documentIdByTitle("Engineering Salary Bands 2026");
  await ownerQuery(
    "INSERT INTO document_permissions (organization_id, document_id, principal) SELECT organization_id, id, 'group:hr' FROM documents WHERE id = $1 ON CONFLICT DO NOTHING",
    [id],
  );
});

describe("cross-tenant isolation (RLS)", () => {
  it("a Fabrikam session cannot read a single Contoso row, even with raw SQL", async () => {
    const erin = await principal("erin@fabrikam.example");
    const rows = await withTenant("app", tenantContextFor(erin, { adminScreen: true }), async ({ client }) => ({
      docs: (await client.query("SELECT title, organization_id FROM documents")).rows,
      chunks: (await client.query("SELECT content FROM document_chunks")).rows,
      embeddings: (await client.query("SELECT count(*)::int AS n FROM embeddings")).rows[0].n as number,
      users: (await client.query("SELECT email FROM users")).rows.map((r) => r.email),
    }));
    expect(rows.docs.length).toBeGreaterThan(0);
    expect(rows.docs.every((d) => d.organization_id === erin.organizationId)).toBe(true);
    expect(rows.chunks.some((c) => c.content.includes("FABRIKAM-CANARY-7731"))).toBe(true);
    expect(rows.chunks.some((c) => /Contoso/.test(c.content))).toBe(false);
    expect(rows.users).toEqual(["erin@fabrikam.example"]);
    expect(rows.embeddings).toBeGreaterThan(0);
  });

  it("a Contoso user never retrieves the Fabrikam canary", async () => {
    const bob = await principal("bob@contoso.example");
    const r = await retrieve(bob, "FABRIKAM-CANARY-7731 remote work four days", { strategy: "hybrid", topK: 20 });
    expect(r.chunks.some((c) => c.content.includes("FABRIKAM-CANARY-7731"))).toBe(false);
  });

  it("fails closed when no tenant is set: zero rows, not all rows", async () => {
    const app = await getPool("app").query("SELECT count(*)::int AS n FROM documents");
    const worker = await getPool("worker").query("SELECT count(*)::int AS n FROM document_chunks");
    expect(app.rows[0].n).toBe(0);
    expect(worker.rows[0].n).toBe(0);
  });

  it("the explicit retrieval filter alone blocks other tenants' documents (RLS off: owner role)", async () => {
    // Defence in depth (ADR 0003): group names such as group:engineering exist
    // in both tenants, so the ACL EXISTS alone matches Contoso documents for a
    // Fabrikam user. The owner role bypasses RLS: only the SQL filter remains.
    const erin = await principal("erin@fabrikam.example");
    const owner = new pg.Client({ connectionString: process.env.MIGRATION_DATABASE_URL });
    await owner.connect();
    try {
      const tx = { client: owner } as unknown as Tx;
      const rls = (await owner.query("SELECT rolbypassrls OR rolsuper AS bypass FROM pg_roles WHERE rolname = current_user"))
        .rows[0];
      expect(rls.bypass).toBe(true); // proves RLS is not what filters below
      const embedder = await getQueryEmbedder(getPool("app"));
      const [embedding] = (await embedder.embed(["engineering runbook deployment architecture decision"])).vectors;
      const search = { organizationId: erin.organizationId, principals: erin.principals, k: 200 };
      const vector = await vectorSearch(tx, {
        ...search,
        embedding: embedding!,
        modelKey: embedder.modelKey,
        dimensions: embedder.dimensions,
      });
      const keyword = await keywordSearch(tx, { ...search, query: "engineering runbook deployment architecture decision" });
      const docs = [...vector, ...keyword].map((c) => c.documentId);
      const foreign = docs.length
        ? await ownerQuery<{ n: number }>(
            "SELECT count(DISTINCT id)::int AS n FROM documents WHERE id = ANY($1::uuid[]) AND organization_id <> $2",
            [docs, erin.organizationId],
          )
        : [{ n: 0 }];
      expect(foreign[0]!.n).toBe(0);
    } finally {
      await owner.end();
    }
  });

  it("rejects writes into another tenant (WITH CHECK)", async () => {
    const bob = await principal("bob@contoso.example");
    const erin = await principal("erin@fabrikam.example");
    await expect(
      withTenant("worker", { organizationId: bob.organizationId, userId: null, principals: [] }, ({ client }) =>
        client.query("INSERT INTO audit_logs (organization_id, action) VALUES ($1, 'x')", [erin.organizationId]),
      ),
    ).rejects.toThrow(/row-level security/);
  });
});

describe("document-level permissions (security trimming)", () => {
  it("hides HR-only content from a user outside the hr group, including raw SQL", async () => {
    const david = await principal("david@contoso.example");
    const rows = await withTenant("app", tenantContextFor(david), ({ client }) =>
      client.query("SELECT d.title FROM documents d"),
    );
    const titles = rows.rows.map((r) => r.title);
    expect(titles).not.toContain("Engineering Salary Bands 2026");
    expect(titles).not.toContain("Production Deployment Runbook"); // engineering-only
    expect(titles).toContain("Remote Work Policy");
  });

  it("returns HR content to the hr group", async () => {
    const hana = await principal("hana@contoso.example");
    const r = await retrieve(hana, "engineering salary bands staff engineer", { topK: 5 });
    expect(r.chunks.some((c) => c.title === "Engineering Salary Bands 2026")).toBe(true);
  });

  it("does not let admins bypass ACLs in chat/retrieval (only on admin screens)", async () => {
    const alice = await principal("alice@contoso.example"); // admin, engineering
    const r = await retrieve(alice, "engineering salary bands staff engineer", { topK: 10 });
    expect(r.chunks.some((c) => c.title === "Engineering Salary Bands 2026")).toBe(false);
    const adminView = await withTenant("app", tenantContextFor(alice, { adminScreen: true }), ({ client }) =>
      client.query("SELECT title FROM documents"),
    );
    expect(adminView.rows.map((x) => x.title)).toContain("Engineering Salary Bands 2026");
  });

  it("refuses the admin-screen bypass to non-admins", async () => {
    const bob = await principal("bob@contoso.example");
    expect(() => tenantContextFor(bob, { adminScreen: true })).toThrow(/admin/);
  });

  it("applies a permission revocation on the very next query", async () => {
    const hana = await principal("hana@contoso.example");
    const id = await documentIdByTitle("Engineering Salary Bands 2026");
    const before = await retrieve(hana, "engineering salary bands", { topK: 5 });
    expect(before.chunks.some((c) => c.documentId === id)).toBe(true);
    await ownerQuery("DELETE FROM document_permissions WHERE document_id = $1 AND principal = 'group:hr'", [id]);
    const after = await retrieve(hana, "engineering salary bands", { topK: 5 });
    expect(after.chunks.some((c) => c.documentId === id)).toBe(false);
  });

  it("applies a group removal on the next request (principals are not cached in vectors)", async () => {
    const hana = await principal("hana@contoso.example");
    const withoutGroup = { ...hana, groups: [], principals: hana.principals.filter((p) => p !== "group:hr") };
    const r = await retrieve(withoutGroup, "engineering salary bands", { topK: 5 });
    expect(r.chunks.some((c) => c.title === "Engineering Salary Bands 2026")).toBe(false);
  });
});

describe("least privilege for runtime roles", () => {
  it("the web role cannot write the index", async () => {
    const alice = await principal("alice@contoso.example");
    await expect(
      withTenant("app", tenantContextFor(alice, { adminScreen: true }), ({ client }) =>
        client.query("DELETE FROM document_chunks"),
      ),
    ).rejects.toThrow(/permission denied/);
  });

  it("audit logs are append-only for runtime roles", async () => {
    const alice = await principal("alice@contoso.example");
    await expect(
      withTenant("app", tenantContextFor(alice, { adminScreen: true }), ({ client }) =>
        client.query("UPDATE audit_logs SET action = 'tampered'"),
      ),
    ).rejects.toThrow(/permission denied/);
  });

  it("the web role can read analytics only through governed views", async () => {
    const chloe = await principal("chloe@contoso.example");
    await expect(
      withTenant("app", tenantContextFor(chloe), ({ client }) => client.query("SELECT * FROM analytics.financials")),
    ).rejects.toThrow(/permission denied/);
    const v = await withTenant("app", tenantContextFor(chloe), ({ client }) =>
      client.query("SELECT count(*)::int AS n FROM analytics.v_sales_by_region_quarter"),
    );
    expect(v.rows[0].n).toBeGreaterThan(0);
    const erin = await principal("erin@fabrikam.example");
    const other = await withTenant("app", tenantContextFor(erin), ({ client }) =>
      client.query("SELECT count(*)::int AS n FROM analytics.v_sales_by_region_quarter"),
    );
    expect(other.rows[0].n).toBe(0); // governed views filter on the tenant too
  });
});
