/**
 * Admin upload → stored blob → document row → idempotent ingest job.
 *
 * Validation happens before anything is stored: size limit, extension
 * allow-list, and magic bytes that must match the declared type (a ".pdf"
 * that is really an executable is rejected). Text content is never executed
 * or rendered as HTML; it is only extracted, chunked and later quoted.
 */
import { getBlobStore } from "@/lib/storage/blob-store";
import { tenantContextFor, type Principal } from "@/lib/auth/principal";
import { withTenant } from "@/lib/db/tenant";
import { insertJob, notifyJobs } from "@/lib/queue/jobs";
import { mimeTypeForFilename, sniffMatches, type SupportedMimeType } from "./extract";
import { sha256 } from "./hash";
import type { IngestPayload } from "./pipeline";

export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024; // see release 2.4 notes: large PDFs need streaming extraction

export class UploadValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UploadValidationError";
  }
}

export function validateUpload(filename: string, bytes: Uint8Array): SupportedMimeType {
  if (bytes.byteLength === 0) throw new UploadValidationError(`${filename}: the file is empty`);
  if (bytes.byteLength > MAX_UPLOAD_BYTES)
    throw new UploadValidationError(`${filename}: larger than ${MAX_UPLOAD_BYTES / 1024 / 1024} MB`);
  const mime = mimeTypeForFilename(filename);
  if (!mime) throw new UploadValidationError(`${filename}: unsupported type (allowed: .md, .txt, .html, .csv, .pdf, .docx)`);
  if (!sniffMatches(mime, bytes)) throw new UploadValidationError(`${filename}: content does not match the ${mime} format`);
  return mime;
}

export function slugForFilename(filename: string): string {
  return filename
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 120);
}

export interface UploadResult {
  documentId: string;
  jobId: string;
  /** false: identical content was already ingested or queued (idempotent). */
  created: boolean;
  filename: string;
}

/**
 * Re-uploading a file with the same name creates a new *version* of the same
 * document; re-uploading identical bytes is a no-op.
 */
export async function registerUpload(
  principal: Principal,
  input: { filename: string; bytes: Uint8Array; principals: string[]; title?: string | null },
): Promise<UploadResult> {
  const mime = validateUpload(input.filename, input.bytes);
  const rawSha = sha256(input.bytes);
  const orgId = principal.organizationId;
  const blobUri = await getBlobStore().put(`${orgId}/${rawSha}`, input.bytes, mime);
  const principals = input.principals.map((p) => (p === "org:all" ? `org:${orgId}` : p));

  const result = await withTenant("app", tenantContextFor(principal, { adminScreen: true }), async (tx) => {
    const source = await tx.client.query<{ id: string }>(
      "SELECT id FROM data_sources WHERE kind = 'upload' ORDER BY created_at LIMIT 1",
    );
    const dataSourceId =
      source.rows[0]?.id ??
      (
        await tx.client.query<{ id: string }>(
          "INSERT INTO data_sources (organization_id, kind, name, default_principals) VALUES ($1, 'upload', 'Uploads', '{org:all}') RETURNING id",
          [orgId],
        )
      ).rows[0]!.id;
    const doc = await tx.client.query<{ id: string; status: string }>(
      `INSERT INTO documents (organization_id, data_source_id, source_item_id, title, mime_type)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (organization_id, data_source_id, source_item_id) DO UPDATE SET mime_type = EXCLUDED.mime_type
       RETURNING id, status`,
      [orgId, dataSourceId, `upload:${slugForFilename(input.filename)}`, input.title || input.filename, mime],
    );
    const documentId = doc.rows[0]!.id;
    const payload: IngestPayload = {
      blobUri,
      rawSha256: rawSha,
      mimeType: mime,
      filename: input.filename,
      title: input.title || null,
      principals,
      metadata: { uploadedBy: principal.userId },
    };
    const restore = doc.rows[0]!.status === "deleted" ? `:restore:${Date.now()}` : "";
    const job = await insertJob(tx, {
      organizationId: orgId,
      type: "ingest_document",
      documentId,
      dataSourceId,
      idempotencyKey: `ingest:${documentId}:${rawSha}${restore}`,
      payload,
    });
    await tx.client.query(
      `INSERT INTO audit_logs (organization_id, actor_user_id, action, target_type, target_id, details) VALUES ($1, $2, 'document.uploaded', 'document', $3, $4)`,
      [
        orgId,
        principal.userId,
        documentId,
        JSON.stringify({ filename: input.filename, bytes: input.bytes.byteLength, sha256: rawSha, jobCreated: job.created }),
      ],
    );
    return { documentId, job };
  });
  await notifyJobs([result.job]);
  return { documentId: result.documentId, jobId: result.job.jobId, created: result.job.created, filename: input.filename };
}
