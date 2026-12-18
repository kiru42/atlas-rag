/**
 * POST /api/admin/upload — multipart upload (one or more files) by an admin.
 * Each file is validated, stored and queued; ingestion runs in the worker.
 * Responds immediately: progress is visible in /admin/jobs.
 */
import { getPrincipal } from "@/lib/auth/session";
import { registerUpload, UploadValidationError } from "@/lib/ingestion/upload";

const PRINCIPAL = /^(org:all|group:[A-Za-z0-9._@-]+)$/;

export async function POST(request: Request) {
  const principal = await getPrincipal();
  if (!principal) return new Response("Unauthorized", { status: 401 });
  if (principal.role !== "admin") return new Response("Forbidden", { status: 403 });

  const form = await request.formData();
  const principals = String(form.get("principals") ?? "org:all")
    .split(",")
    .map((p) => p.trim())
    .filter((p) => PRINCIPAL.test(p));
  if (principals.length === 0)
    return Response.json({ error: "at least one valid principal (org:all or group:<name>) is required" }, { status: 400 });

  const results = [];
  for (const entry of form.getAll("files")) {
    if (!(entry instanceof File)) continue;
    try {
      const r = await registerUpload(principal, {
        filename: entry.name,
        bytes: new Uint8Array(await entry.arrayBuffer()),
        principals,
      });
      results.push({ filename: entry.name, ok: true, documentId: r.documentId, jobId: r.jobId, duplicate: !r.created });
    } catch (error) {
      if (!(error instanceof UploadValidationError)) throw error;
      results.push({ filename: entry.name, ok: false, error: error.message });
    }
  }
  return Response.json({ results }, { status: results.some((r) => r.ok) ? 200 : 400 });
}
