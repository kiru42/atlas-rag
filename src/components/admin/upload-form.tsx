"use client";

/**
 * Upload form: validates on the client for fast feedback (size/extension),
 * but the server re-validates everything (extension allow-list, magic bytes,
 * size) — the client check is a convenience, not a control.
 */
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

const ACCEPT = ".md,.markdown,.txt,.html,.htm,.pdf,.docx";
const MAX_BYTES = 25 * 1024 * 1024;

interface Result {
  filename: string;
  ok: boolean;
  error?: string;
  duplicate?: boolean;
}

export function UploadForm() {
  const router = useRouter();
  const [results, setResults] = useState<Result[]>([]);
  const [busy, setBusy] = useState(false);

  async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const files = form.getAll("files").filter((f): f is File => f instanceof File && f.size > 0);
    const tooBig = files.filter((f) => f.size > MAX_BYTES);
    if (files.length === 0 || tooBig.length > 0) {
      setResults(
        files.length === 0
          ? [{ filename: "—", ok: false, error: "choose at least one file" }]
          : tooBig.map((f) => ({ filename: f.name, ok: false, error: "larger than 25 MB" })),
      );
      return;
    }
    setBusy(true);
    try {
      const res = await fetch("/api/admin/upload", { method: "POST", body: form });
      const body = (await res.json().catch(() => ({ results: [{ filename: "—", ok: false, error: `HTTP ${res.status}` }] }))) as {
        results?: Result[];
        error?: string;
      };
      setResults(body.results ?? [{ filename: "—", ok: false, error: body.error ?? `HTTP ${res.status}` }]);
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={onSubmit} className="space-y-3 rounded-lg border p-4" data-testid="upload-form">
      <div className="space-y-1">
        <Label htmlFor="files">Files (Markdown, text, HTML, PDF with a text layer, DOCX — max 25 MB)</Label>
        <Input id="files" name="files" type="file" multiple accept={ACCEPT} data-testid="upload-input" />
      </div>
      <div className="space-y-1">
        <Label htmlFor="principals">Who can read it (comma-separated: org:all, group:engineering, group:hr…)</Label>
        <Input id="principals" name="principals" defaultValue="org:all" data-testid="upload-principals" />
      </div>
      <Button type="submit" disabled={busy} data-testid="upload-submit">
        {busy ? "Uploading…" : "Upload and index"}
      </Button>
      {results.length > 0 && (
        <ul className="space-y-1 text-sm" data-testid="upload-results">
          {results.map((r, i) => (
            <li key={i} className={r.ok ? "text-green-700" : "text-destructive"}>
              {r.filename}:{" "}
              {r.ok
                ? r.duplicate
                  ? "identical content already indexed (no new job)"
                  : "queued for ingestion — see Ingestion jobs"
                : r.error}
            </li>
          ))}
        </ul>
      )}
    </form>
  );
}
