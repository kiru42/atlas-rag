/**
 * Connector synchronization (filesystem connector on a temporary folder) and
 * embedding-model migration with a controlled cutover.
 */
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setConnectorForTests } from "@/lib/connectors/registry";
import { SharePointConnector } from "@/lib/connectors/sharepoint";
import { syncDataSource } from "@/lib/connectors/sync";
import { withTenant, workerContext } from "@/lib/db/tenant";
import { activateModel, coverage, enqueueReembedding, registerModel } from "@/lib/ingestion/embedding-migration";
import { insertJob } from "@/lib/queue/jobs";
import type { JobRow } from "@/lib/queue/runner";
import { retrieve } from "@/lib/retrieval/retrieve";
import { createRunner } from "@/worker/handlers";
import { drainJobs } from "@/worker/drain";
import { ownerQuery, principal } from "./helpers";

const root = path.resolve("seed/documents");
let tmpName = "";
let dataSourceId = "";
let orgId = "";

async function sync() {
  await withTenant("worker", workerContext(orgId), (tx) =>
    insertJob(tx, {
      organizationId: orgId,
      type: "sync_source",
      dataSourceId,
      idempotencyKey: `test-sync:${Date.now()}:${Math.random()}`,
    }),
  );
  return drainJobs(createRunner());
}

beforeAll(async () => {
  const bob = await principal("bob@contoso.example");
  orgId = bob.organizationId;
  const dir = await mkdtemp(path.join(root, "tmp-sync-"));
  tmpName = path.basename(dir);
  const [ds] = await ownerQuery<{ id: string }>(
    `INSERT INTO data_sources (organization_id, kind, name, scope, default_principals) VALUES ($1, 'filesystem', $2, $3, '{org:all}') RETURNING id`,
    [orgId, `test ${tmpName}`, JSON.stringify({ root: tmpName })],
  );
  dataSourceId = ds!.id;
});

afterAll(async () => {
  await rm(path.join(root, tmpName), { recursive: true, force: true });
  await ownerQuery("DELETE FROM data_sources WHERE id = $1", [dataSourceId]);
});

describe("connector synchronization", () => {
  it("ingests new files with their source ACL, then only processes changes", async () => {
    await mkdir(path.join(root, tmpName, "hr"), { recursive: true });
    await writeFile(
      path.join(root, tmpName, "hr", "bonus.md"),
      "---\ntitle: Bonus scheme\nacl: [group:hr]\n---\n# Bonus scheme\n\nThe BONUS-2027 scheme pays up to 8% of base salary.\n",
    );
    await writeFile(
      path.join(root, tmpName, "faq.md"),
      "---\ntitle: Office FAQ\nacl: [org:all]\n---\n# Office FAQ\n\nThe office opens at 8:00 with badge FAQ-1100.\n",
    );
    const first = await sync();
    expect(first.filter((o) => o.status === "completed")).toHaveLength(3); // 1 sync + 2 ingests

    const second = await sync();
    expect(second).toHaveLength(1); // nothing changed: only the sync job ran
    const [cursor] = await ownerQuery<{ stats: { seen: number } }>(
      "SELECT stats FROM synchronization_cursors WHERE data_source_id = $1",
      [dataSourceId],
    );
    expect(cursor!.stats.seen).toBe(0);

    const hana = await principal("hana@contoso.example");
    const bob = await principal("bob@contoso.example");
    expect((await retrieve(hana, "BONUS-2027 scheme", { strategy: "keyword" })).chunks.length).toBeGreaterThan(0);
    expect((await retrieve(bob, "BONUS-2027 scheme", { strategy: "keyword" })).chunks.length).toBe(0);
  });

  it("propagates an ACL change from the source (revocation and grant)", async () => {
    await writeFile(
      path.join(root, tmpName, "hr", "bonus.md"),
      "---\ntitle: Bonus scheme\nacl: [group:engineering]\n---\n# Bonus scheme\n\nThe BONUS-2027 scheme pays up to 8% of base salary.\n",
    );
    await sync();
    const hana = await principal("hana@contoso.example");
    const bob = await principal("bob@contoso.example");
    expect((await retrieve(hana, "BONUS-2027 scheme", { strategy: "keyword" })).chunks.length).toBe(0);
    expect((await retrieve(bob, "BONUS-2027 scheme", { strategy: "keyword" })).chunks.length).toBeGreaterThan(0);
  });

  it("propagates deletions from the source", async () => {
    await rm(path.join(root, tmpName, "faq.md"));
    await sync();
    const [doc] = await ownerQuery<{ status: string }>(
      "SELECT status FROM documents WHERE data_source_id = $1 AND source_item_id = 'faq.md'",
      [dataSourceId],
    );
    expect(doc!.status).toBe("deleted");
    const bob = await principal("bob@contoso.example");
    const r = await retrieve(bob, "FAQ-1100 office", { strategy: "keyword", topK: 20 });
    expect(r.chunks.some((c) => c.content.includes("FAQ-1100"))).toBe(false);
  });
});

describe("SharePoint resync after an expired delta token (410 Gone)", () => {
  const GRAPH = "https://graph.microsoft.com/v1.0/drives/b!test";
  let spSourceId = "";
  const file = (id: string) => ({
    id,
    name: `${id}.md`,
    cTag: `c:${id}`,
    lastModifiedDateTime: "2026-12-01T09:00:00Z",
    file: { mimeType: "text/markdown" },
  });
  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

  /** A fake drive: `files` exist now; the stored token is expired; one item's download can be made to fail. */
  function graph(files: string[], opts: { failDownloadOf?: string } = {}) {
    return async (url: string) => {
      // First enumeration, and any later incremental call with a valid token.
      if (url === `${GRAPH}/root/delta` || /token=t\d$/.test(url))
        return json({ value: files.map(file), "@odata.deltaLink": `${GRAPH}/root/delta?token=t1` });
      if (url.endsWith("token=expired"))
        return json({ error: { code: "resyncChangesApplyDifferences", message: "Resync required." } }, 410, {
          Location: `${GRAPH}/root/delta?token=fresh`,
        });
      // Fresh enumeration over two pages: the items deleted meanwhile are simply absent.
      if (url.endsWith("token=fresh"))
        return json({ value: files.slice(0, 1).map(file), "@odata.nextLink": `${GRAPH}/root/delta?token=fresh2` });
      if (url.endsWith("token=fresh2"))
        return json({ value: files.slice(1).map(file), "@odata.deltaLink": `${GRAPH}/root/delta?token=t2` });
      const content = /items\/([^/]+)\/content$/.exec(url)?.[1];
      if (content)
        return content === opts.failDownloadOf
          ? json({ error: { code: "invalidRequest" } }, 400)
          : new Response(`# ${content}\n\nRESYNC-${content} body text.\n`);
      if (url.endsWith("/permissions")) return json({ value: [{ roles: ["read"], link: { scope: "organization" } }] });
      throw new Error(`unexpected ${url}`);
    };
  }

  async function runSync(fetchImpl: (url: string) => Promise<Response>) {
    const job = await withTenant("worker", workerContext(orgId), (tx) =>
      insertJob(tx, {
        organizationId: orgId,
        type: "sync_source",
        dataSourceId: spSourceId,
        idempotencyKey: `test-sp-sync:${Date.now()}:${Math.random()}`,
      }),
    );
    const row = {
      id: job.jobId,
      organization_id: orgId,
      type: "sync_source",
      document_id: null,
      data_source_id: spSourceId,
      attempts: 1,
      max_attempts: 5,
      payload: {},
    } as JobRow;
    // Run the sync directly (fake Graph), then let the worker ingest what it enqueued.
    await ownerQuery("UPDATE ingestion_jobs SET status = 'running' WHERE id = $1", [job.jobId]);
    const stats = await syncDataSource(row, { fetch: fetchImpl as typeof fetch });
    await ownerQuery("UPDATE ingestion_jobs SET status = 'completed' WHERE id = $1", [job.jobId]);
    await drainJobs(createRunner());
    return stats;
  }
  const statuses = async () =>
    Object.fromEntries(
      (
        await ownerQuery<{ source_item_id: string; status: string }>(
          "SELECT source_item_id, status FROM documents WHERE data_source_id = $1 ORDER BY 1",
          [spSourceId],
        )
      ).map((r) => [r.source_item_id, r.status]),
    );
  const expireToken = () =>
    ownerQuery("UPDATE synchronization_cursors SET cursor = $2 WHERE data_source_id = $1", [
      spSourceId,
      JSON.stringify({ deltaLink: `${GRAPH}/root/delta?token=expired` }),
    ]);

  beforeAll(async () => {
    setConnectorForTests("sharepoint", new SharePointConnector(async () => async () => "fake-token"));
    const [ds] = await ownerQuery<{ id: string }>(
      `INSERT INTO data_sources (organization_id, kind, name, scope, default_principals) VALUES ($1, 'sharepoint', 'test drive', $2, '{org:all}') RETURNING id`,
      [orgId, JSON.stringify({ driveId: "b!test" })],
    );
    spSourceId = ds!.id;
  });
  afterAll(async () => {
    setConnectorForTests("sharepoint", new SharePointConnector());
    await ownerQuery("DELETE FROM data_sources WHERE id = $1", [spSourceId]);
  });

  it("re-enumerates the drive and deletes what disappeared while the token was expired", async () => {
    await runSync(graph(["SPA", "SPB", "SPC"]));
    expect(Object.keys(await statuses())).toEqual(["SPA", "SPB", "SPC"]);

    await expireToken();
    const stats = await runSync(graph(["SPA", "SPC"])); // SPB deleted while the token was expired
    expect(stats.status).toBe("ok");
    expect(await statuses()).toMatchObject({
      SPA: expect.not.stringMatching("deleted"),
      SPB: "deleted",
      SPC: expect.not.stringMatching("deleted"),
    });
    const [cursor] = await ownerQuery<{ cursor: Record<string, unknown> }>(
      "SELECT cursor FROM synchronization_cursors WHERE data_source_id = $1",
      [spSourceId],
    );
    expect(cursor!.cursor).toEqual({ deltaLink: `${GRAPH}/root/delta?token=t2` });
  });

  it("deletes nothing while a resync is incomplete, then finishes it on the next run", async () => {
    await runSync(graph(["SPA", "SPB", "SPC"])); // SPB re-created, back to three live items
    await expireToken();
    const partial = await runSync(graph(["SPA", "SPC"], { failDownloadOf: "SPC" }));
    expect(partial.status).toBe("partial");
    expect((await statuses()).SPB).not.toBe("deleted"); // the enumeration did not finish: no sweep

    const resumed = await runSync(graph(["SPA", "SPC"]));
    expect(resumed.status).toBe("ok");
    expect(await statuses()).toMatchObject({ SPA: expect.not.stringMatching("deleted"), SPB: "deleted" });
  });
});

describe("embedding model migration (versioned embeddings, controlled cutover)", () => {
  const NEW = "demo/hash-ngram-v2/256";

  it("dual-indexes, backfills, then switches queries atomically", async () => {
    await registerModel(process.env.MIGRATION_DATABASE_URL!, {
      key: NEW,
      provider: "demo",
      deployment: "hash-ngram-v2",
      dimensions: 256,
    });
    const [idx] = await ownerQuery("SELECT indexname FROM pg_indexes WHERE indexname = 'embeddings_hnsw_demo_hash_ngram_v2_256'");
    expect(idx).toBeDefined();

    expect((await coverage(orgId, NEW)).ratio).toBe(0);
    // Queries still use the active (v1) model while v2 is building.
    const bob = await principal("bob@contoso.example");
    expect((await retrieve(bob, "deployment runbook", { strategy: "vector" })).modelKey).toBe("demo/hash-ngram-v1/384");

    expect(await enqueueReembedding(orgId, NEW)).toBeGreaterThan(0);
    await drainJobs(createRunner());
    expect((await coverage(orgId, NEW)).ratio).toBe(1);

    await activateModel(process.env.MIGRATION_DATABASE_URL!, NEW);
    const after = await retrieve(bob, "How do I fix ERR-DEPLOY-4012?", { strategy: "vector", topK: 5 });
    expect(after.modelKey).toBe(NEW);
    expect(after.chunks.length).toBeGreaterThan(0);
  });

  it("dual-writes new content for every non-retired model", async () => {
    const [m] = await ownerQuery<{ n: string }>(
      "SELECT count(DISTINCT model_key) AS n FROM embeddings WHERE model_key IN ('demo/hash-ngram-v1/384', $1)",
      [NEW],
    );
    expect(Number(m!.n)).toBe(2);
    // restore the original active model for the other test files
    await activateModel(process.env.MIGRATION_DATABASE_URL!, "demo/hash-ngram-v1/384");
    await ownerQuery("UPDATE embedding_models SET status = 'retired' WHERE key = $1", [NEW]);
  });
});
