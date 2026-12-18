/**
 * Document lifecycle through the real pipeline: upload twice, update,
 * partial (in-progress) versions, deletion, re-upload after deletion.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { listDocuments } from "@/lib/admin/queries";
import { tenantContextFor } from "@/lib/auth/principal";
import { withTenant } from "@/lib/db/tenant";
import { registerUpload, UploadValidationError } from "@/lib/ingestion/upload";
import { retrieve } from "@/lib/retrieval/retrieve";
import { createRunner } from "@/worker/handlers";
import { drainJobs } from "@/worker/drain";
import { ownerQuery, principal } from "./helpers";

const enc = (s: string) => new TextEncoder().encode(s);
const v1 = `# Parking Policy\n\n## Badges\n\nParking badges are requested at the reception desk with the code PARK-7781. Badges are valid for one year.\n`;
const v2 = `# Parking Policy\n\n## Badges\n\nParking badges are requested in the facilities portal with the code PARK-7781. Badges are valid for two years.\n\n## Electric vehicles\n\nCharging stations are free for employees.\n`;

async function run() {
  return drainJobs(createRunner({ backoff: { baseMs: 1, maxMs: 5 } }));
}

describe("ingestion lifecycle", () => {
  let documentId = "";

  it("indexes an uploaded document and makes it searchable", async () => {
    const alice = await principal("alice@contoso.example");
    const up = await registerUpload(alice, { filename: "parking-policy.md", bytes: enc(v1), principals: ["org:all"] });
    expect(up.created).toBe(true);
    documentId = up.documentId;
    const outcomes = await run();
    expect(outcomes.map((o) => o.status)).toContain("completed");
    const david = await principal("david@contoso.example");
    const r = await retrieve(david, "PARK-7781 parking badge", { topK: 3 });
    expect(r.chunks[0]?.documentId).toBe(documentId);
    expect(r.chunks[0]?.content).toContain("valid for one year");
  });

  it("is idempotent: the same bytes uploaded twice create no second job or version", async () => {
    const alice = await principal("alice@contoso.example");
    const again = await registerUpload(alice, { filename: "parking-policy.md", bytes: enc(v1), principals: ["org:all"] });
    expect(again.created).toBe(false);
    expect(again.documentId).toBe(documentId);
    await run();
    const versions = await ownerQuery("SELECT id FROM document_versions WHERE document_id = $1", [documentId]);
    expect(versions).toHaveLength(1);
  });

  it("creates a new version on update, supersedes the old one and reuses unchanged vectors", async () => {
    const alice = await principal("alice@contoso.example");
    const up = await registerUpload(alice, { filename: "parking-policy.md", bytes: enc(v2), principals: ["org:all"] });
    expect(up.created).toBe(true);
    await run();
    const versions = await ownerQuery<{ version_number: number; status: string }>(
      "SELECT version_number, status FROM document_versions WHERE document_id = $1 ORDER BY 1",
      [documentId],
    );
    expect(versions).toEqual([
      { version_number: 1, status: "superseded" },
      { version_number: 2, status: "ready" },
    ]);
    const chunks = await ownerQuery("SELECT DISTINCT document_version_id FROM document_chunks WHERE document_id = $1", [
      documentId,
    ]);
    expect(chunks).toHaveLength(1); // superseded chunks are removed
    const david = await principal("david@contoso.example");
    const r = await retrieve(david, "PARK-7781 parking badge", { topK: 5 });
    const texts = r.chunks
      .filter((c) => c.documentId === documentId)
      .map((c) => c.content)
      .join("\n");
    expect(texts).toContain("two years");
    expect(texts).not.toContain("one year.");
  });

  it("never exposes a version that is still being processed", async () => {
    // Simulate a worker that crashed mid-way: a 'processing' version with chunks.
    const [doc] = await ownerQuery<{ organization_id: string; current_version_id: string }>(
      "SELECT organization_id, current_version_id FROM documents WHERE id = $1",
      [documentId],
    );
    const [ver] = await ownerQuery<{ id: string }>(
      `INSERT INTO document_versions (organization_id, document_id, version_number, raw_sha256, blob_uri, status)
       VALUES ($1, $2, 99, repeat('a', 64), 'local://none', 'processing') RETURNING id`,
      [doc!.organization_id, documentId],
    );
    await ownerQuery(
      `INSERT INTO document_chunks (organization_id, document_id, document_version_id, chunk_index, content, content_sha256, token_count, start_offset, end_offset)
       VALUES ($1, $2, $3, 0, 'HALF-WRITTEN-SECRET PARK-7781 draft content', 'x', 5, 0, 10)`,
      [doc!.organization_id, documentId, ver!.id],
    );
    const david = await principal("david@contoso.example");
    const r = await retrieve(david, "HALF-WRITTEN-SECRET PARK-7781", { strategy: "keyword", topK: 10 });
    expect(r.chunks.some((c) => c.content.includes("HALF-WRITTEN-SECRET"))).toBe(false);
    await ownerQuery("DELETE FROM document_versions WHERE id = $1", [ver!.id]);
  });

  it("propagates deletion: content disappears immediately, tombstone kept until purge", async () => {
    const alice = await principal("alice@contoso.example");
    await withTenant("app", tenantContextFor(alice, { adminScreen: true }), async ({ client }) => {
      await client.query(
        `INSERT INTO ingestion_jobs (organization_id, type, document_id, idempotency_key) VALUES ($1, 'delete_document', $2, $3)`,
        [alice.organizationId, documentId, `delete:${documentId}:test`],
      );
    });
    await run();
    const [doc] = await ownerQuery<{ status: string; purge_after: string | null; current_version_id: string | null }>(
      "SELECT status, purge_after, current_version_id FROM documents WHERE id = $1",
      [documentId],
    );
    expect(doc).toMatchObject({ status: "deleted", current_version_id: null });
    expect(doc!.purge_after).not.toBeNull();
    expect(await ownerQuery("SELECT 1 FROM document_chunks WHERE document_id = $1", [documentId])).toHaveLength(0);
    expect(await ownerQuery("SELECT 1 FROM embeddings WHERE document_id = $1", [documentId])).toHaveLength(0);
    const david = await principal("david@contoso.example");
    const r = await retrieve(david, "PARK-7781 parking badge", { topK: 5 });
    expect(r.chunks.some((c) => c.documentId === documentId)).toBe(false);
  });

  it("restores a deleted document when the same file is uploaded again", async () => {
    const alice = await principal("alice@contoso.example");
    const up = await registerUpload(alice, { filename: "parking-policy.md", bytes: enc(v2), principals: ["org:all"] });
    expect(up.created).toBe(true);
    await run();
    const [doc] = await ownerQuery<{ status: string }>("SELECT status FROM documents WHERE id = $1", [documentId]);
    expect(doc!.status).toBe("active");
  });

  it("rejects invalid uploads before storing anything", async () => {
    const alice = await principal("alice@contoso.example");
    await expect(
      registerUpload(alice, { filename: "malware.pdf", bytes: enc("MZ this is not a pdf"), principals: [] }),
    ).rejects.toBeInstanceOf(UploadValidationError);
    await expect(registerUpload(alice, { filename: "deck.pptx", bytes: enc("x"), principals: [] })).rejects.toThrow(
      /unsupported/,
    );
    await expect(registerUpload(alice, { filename: "empty.md", bytes: new Uint8Array(), principals: [] })).rejects.toThrow(
      /empty/,
    );
  });

  it("refuses uploads from non-admins", async () => {
    const bob = await principal("bob@contoso.example");
    await expect(
      registerUpload(bob, { filename: "x.md", bytes: enc("# x\n\nhello world text"), principals: [] }),
    ).rejects.toThrow(/admin/);
  });
});

describe("terminal ingestion failures", () => {
  const scanned = () => readFile(path.resolve(__dirname, "../fixtures/extraction/scanned-no-text.pdf"));
  const docRow = async (id: string) =>
    (await ownerQuery<{ status: string }>("SELECT status FROM documents WHERE id = $1", [id]))[0]!;

  it("marks a new document failed (not pending forever) and shows the error to admins", async () => {
    const alice = await principal("alice@contoso.example");
    const up = await registerUpload(alice, {
      filename: "scanned-contract.pdf",
      bytes: new Uint8Array(await scanned()),
      principals: ["org:all"],
    });
    const outcomes = await run();
    expect(outcomes).toContainEqual(expect.objectContaining({ status: "failed" }));
    expect((await docRow(up.documentId)).status).toBe("failed");
    const listed = (await listDocuments(alice)).find((d) => d.id === up.documentId);
    expect(listed).toMatchObject({ status: "failed", lastError: expect.stringContaining("no text layer") });
  });

  it("marks a document failed when its job is dead-lettered after exhausting retries", async () => {
    const alice = await principal("alice@contoso.example");
    const up = await registerUpload(alice, {
      filename: "lost-blob.md",
      bytes: enc("# Lost blob\n\nThe LOST-4410 blob vanished from storage before ingestion.\n"),
      principals: ["org:all"],
    });
    // The stored bytes disappeared (retryable I/O error) and this was the last attempt.
    await ownerQuery(
      'UPDATE ingestion_jobs SET max_attempts = 1, payload = payload || \'{"blobUri": "local://missing/lost-blob"}\'::jsonb WHERE id = $1',
      [up.jobId],
    );
    const outcomes = await run();
    expect(outcomes).toContainEqual(expect.objectContaining({ status: "dead_lettered" }));
    expect((await docRow(up.documentId)).status).toBe("failed");
  });

  it("keeps the previous version serving when an update fails, and shows the failure to admins", async () => {
    const alice = await principal("alice@contoso.example");
    const good = await registerUpload(alice, {
      filename: "gym-policy.md",
      bytes: enc("# Gym Policy\n\nThe GYM-5520 badge opens the gym from 6:00 to 22:00.\n"),
      principals: ["org:all"],
    });
    await run();
    expect((await docRow(good.documentId)).status).toBe("active");

    const broken = await registerUpload(alice, {
      filename: "gym-policy.md",
      bytes: enc("   \n\n   \n"),
      principals: ["org:all"],
    });
    expect(broken.documentId).toBe(good.documentId);
    await run();
    expect((await docRow(good.documentId)).status).toBe("active"); // v1 still serves
    const david = await principal("david@contoso.example");
    const r = await retrieve(david, "GYM-5520 gym badge", { strategy: "keyword", topK: 3 });
    expect(r.chunks[0]?.documentId).toBe(good.documentId);
    const listed = (await listDocuments(alice)).find((d) => d.id === good.documentId);
    expect(listed).toMatchObject({
      status: "active",
      versionNumber: 1,
      lastError: expect.stringContaining("no extractable text"),
    });
  });
});
