import Link from "next/link";
import { notFound } from "next/navigation";
import { Badge } from "@/components/ui/badge";
import { tenantContextFor } from "@/lib/auth/principal";
import { requirePrincipal } from "@/lib/auth/session";
import { withTenant } from "@/lib/db/tenant";

/**
 * Document preview. Access is decided by RLS: if the caller may not read the
 * document, the row simply does not exist for them → 404 (we do not even
 * confirm the document exists).
 */
export default async function DocumentPage({ params, searchParams }: PageProps<"/documents/[id]">) {
  const { id } = await params;
  const { chunk } = await searchParams;
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();
  const principal = await requirePrincipal();

  const data = await withTenant("app", tenantContextFor(principal), async ({ client }) => {
    const doc = await client.query<{
      title: string;
      mime_type: string;
      language: string | null;
      source_url: string | null;
      metadata: Record<string, unknown>;
      version_number: number;
      indexed_at: Date | null;
      extracted_text: string | null;
    }>(
      `SELECT d.title, d.mime_type, d.language, d.source_url, d.metadata, v.version_number, v.indexed_at, v.extracted_text
       FROM documents d JOIN document_versions v ON v.id = d.current_version_id
       WHERE d.id = $1 AND d.status = 'active'`,
      [id],
    );
    if (!doc.rows[0]) return null;
    const chunks = await client.query<{
      id: string;
      chunk_index: number;
      heading_path: string;
      content: string;
      token_count: number;
      page_number: number | null;
      kind: string;
    }>(
      `SELECT c.id, c.chunk_index, c.heading_path, c.content, c.token_count, c.page_number, c.kind
       FROM document_chunks c JOIN documents d ON d.id = c.document_id AND d.current_version_id = c.document_version_id
       WHERE c.document_id = $1 ORDER BY c.chunk_index`,
      [id],
    );
    return { doc: doc.rows[0], chunks: chunks.rows };
  });
  if (!data) notFound();
  const { doc, chunks } = data;

  return (
    <article className="space-y-4">
      <Link href="/chat" className="text-sm text-muted-foreground hover:underline">
        ← Back to chat
      </Link>
      <h1 className="text-2xl font-semibold" data-testid="document-title">
        {doc.title}
      </h1>
      <div className="flex flex-wrap gap-2 text-xs">
        <Badge variant="outline">version {doc.version_number}</Badge>
        <Badge variant="outline">{doc.mime_type}</Badge>
        {doc.language && <Badge variant="outline">{doc.language}</Badge>}
        {typeof doc.metadata.status === "string" && (
          <Badge variant={doc.metadata.status === "superseded" ? "destructive" : "secondary"}>{doc.metadata.status}</Badge>
        )}
        {doc.indexed_at && (
          <span className="text-muted-foreground">indexed {doc.indexed_at.toISOString().slice(0, 16).replace("T", " ")} UTC</span>
        )}
        {doc.source_url && (
          <a className="text-blue-700 hover:underline" href={doc.source_url} rel="noreferrer noopener" target="_blank">
            open in source system
          </a>
        )}
      </div>
      <p className="text-sm text-muted-foreground">
        Extracted text, split into the chunks that retrieval searches. The highlighted chunk is the one that was cited.
      </p>
      <ol className="space-y-2">
        {chunks.map((c) => (
          <li
            key={c.id}
            id={`chunk-${c.id}`}
            data-testid="document-chunk"
            className={`rounded border p-3 ${c.id === chunk ? "border-blue-500 bg-blue-50" : ""}`}
          >
            <div className="mb-1 text-xs text-muted-foreground">
              #{c.chunk_index} · {c.kind} · {c.token_count} tokens{c.heading_path ? ` · ${c.heading_path}` : ""}
              {c.page_number ? ` · page ${c.page_number}` : ""}
            </div>
            <pre className="whitespace-pre-wrap font-sans text-sm">{c.content}</pre>
          </li>
        ))}
      </ol>
    </article>
  );
}
