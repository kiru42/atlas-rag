import Link from "next/link";
import { UploadForm } from "@/components/admin/upload-form";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { deleteDocumentAction, syncSourceAction, updatePermissionsAction } from "@/lib/admin/actions";
import { listDocuments } from "@/lib/admin/queries";
import { tenantContextFor } from "@/lib/auth/principal";
import { requireAdmin } from "@/lib/auth/session";
import { withTenant } from "@/lib/db/tenant";

export default async function AdminDocumentsPage() {
  const principal = await requireAdmin();
  const [documents, sources] = await Promise.all([
    listDocuments(principal),
    withTenant(
      "app",
      tenantContextFor(principal, { adminScreen: true }),
      async ({ client }) =>
        (
          await client.query<{ id: string; name: string; kind: string; last_synced_at: Date | null }>(
            "SELECT id, name, kind, last_synced_at FROM data_sources WHERE kind <> 'upload' ORDER BY name",
          )
        ).rows,
    ),
  ]);
  const orgPrincipal = `org:${principal.organizationId}`;
  const show = (p: string) => (p === orgPrincipal ? "org:all" : p);

  return (
    <>
      <h1 className="text-2xl font-semibold">Documents</h1>
      <UploadForm />

      <section className="space-y-2">
        <h2 className="text-lg font-semibold">Connected sources</h2>
        <ul className="space-y-1 text-sm">
          {sources.map((s) => (
            <li key={s.id} className="flex items-center gap-3">
              <Badge variant="outline">{s.kind}</Badge>
              <span>{s.name}</span>
              <span className="text-xs text-muted-foreground">
                {s.last_synced_at
                  ? `last sync ${s.last_synced_at.toISOString().slice(0, 16).replace("T", " ")} UTC`
                  : "never synced"}
              </span>
              <form action={syncSourceAction}>
                <input type="hidden" name="dataSourceId" value={s.id} />
                <Button size="xs" variant="outline" type="submit">
                  Sync now
                </Button>
              </form>
            </li>
          ))}
          {sources.length === 0 && <li className="text-muted-foreground">No connector configured.</li>}
        </ul>
      </section>

      <section className="space-y-2">
        <h2 className="text-lg font-semibold">{documents.length} documents</h2>
        <Table data-testid="documents-table">
          <TableHeader>
            <TableRow>
              <TableHead>Title</TableHead>
              <TableHead>Source</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Version</TableHead>
              <TableHead>Chunks</TableHead>
              <TableHead>Readers (ACL)</TableHead>
              <TableHead />
            </TableRow>
          </TableHeader>
          <TableBody>
            {documents.map((d) => (
              <TableRow key={d.id} data-testid="document-row">
                <TableCell className="max-w-xs truncate font-medium">
                  {d.status === "active" ? (
                    <Link href={`/documents/${d.id}`} className="hover:underline">
                      {d.title}
                    </Link>
                  ) : (
                    d.title
                  )}
                </TableCell>
                <TableCell className="text-xs">
                  {d.sourceKind} · {d.mimeType.split("/").pop()}
                  {d.language ? ` · ${d.language}` : ""}
                </TableCell>
                <TableCell className="max-w-56">
                  <Badge
                    data-testid="document-status"
                    variant={d.status === "active" ? "secondary" : d.status === "failed" ? "destructive" : "outline"}
                  >
                    {d.status}
                  </Badge>
                  {d.lastError && (
                    <p data-testid="document-error" className="mt-1 text-xs whitespace-normal text-destructive">
                      {d.status === "active" ? "Last update failed, previous version still served: " : "Ingestion failed: "}
                      {d.lastError}
                    </p>
                  )}
                </TableCell>
                <TableCell className="text-xs">{d.versionNumber ? `v${d.versionNumber}` : "—"}</TableCell>
                <TableCell className="tabular-nums">{d.chunks}</TableCell>
                <TableCell>
                  {d.status === "active" ? (
                    <form action={updatePermissionsAction} className="flex gap-1">
                      <input type="hidden" name="documentId" value={d.id} />
                      <Input
                        name="principals"
                        defaultValue={d.principals.map(show).join(", ")}
                        className="h-7 w-56 text-xs"
                        aria-label={`Readers of ${d.title}`}
                      />
                      <Button size="xs" variant="outline" type="submit">
                        Save
                      </Button>
                    </form>
                  ) : (
                    <span className="text-xs text-muted-foreground">—</span>
                  )}
                </TableCell>
                <TableCell>
                  {d.status !== "deleted" && (
                    <form action={deleteDocumentAction}>
                      <input type="hidden" name="documentId" value={d.id} />
                      <Button size="xs" variant="destructive" type="submit">
                        Delete
                      </Button>
                    </form>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </section>
    </>
  );
}
