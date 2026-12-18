/**
 * Filesystem / Markdown connector — works locally without credentials.
 *
 * Reads a folder (the seed corpus by default). Change detection: sha256 per
 * file kept in the cursor; deletions: files present in the previous cursor but
 * missing now. Permissions and language come from Markdown front matter
 * (`acl: [group:hr]`) or a `<file>.atlas.json` sidecar for binary files; the
 * symbolic principal `org:all` means "everyone in this organization".
 *
 * Root folders are confined to FILESYSTEM_CONNECTOR_ROOT so an admin cannot
 * point the connector at /etc.
 */
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { mimeTypeForFilename, parseFrontMatter } from "@/lib/ingestion/extract";
import { sha256 } from "@/lib/ingestion/hash";
import { PermanentError } from "@/lib/queue/retry";
import type { ChangePage, Connector, ConnectorContext, SourceItem } from "./types";

const allowedRoot = () => path.resolve(process.env.FILESYSTEM_CONNECTOR_ROOT ?? "seed/documents");

function resolveRoot(ctx: ConnectorContext): string {
  const root = path.resolve(allowedRoot(), String(ctx.scope.root ?? ""));
  if (root !== allowedRoot() && !root.startsWith(allowedRoot() + path.sep))
    throw new PermanentError("filesystem root outside FILESYSTEM_CONNECTOR_ROOT");
  return root;
}

async function walk(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = await Promise.all(
    entries.map((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : Promise.resolve([path.join(dir, e.name)]))),
  );
  return files.flat();
}

interface Sidecar {
  title?: string;
  acl?: string[];
  lang?: "en" | "fr";
  [key: string]: unknown;
}

async function readSidecar(file: string): Promise<Sidecar> {
  try {
    return JSON.parse(await readFile(`${file}.atlas.json`, "utf8")) as Sidecar;
  } catch {
    return {};
  }
}

export function mapSymbolicPrincipals(principals: string[], organizationId: string): string[] {
  return principals.map((p) => (p === "org:all" ? `org:${organizationId}` : p));
}

export class FilesystemConnector implements Connector {
  readonly kind = "filesystem" as const;
  readonly requiresCredentials = false;
  readonly capabilities = {
    incremental: true,
    deletionDetection: "cursor-diff",
    permissions: "per-item",
    changeNotifications: false,
  } as const;

  async testConnection(ctx: ConnectorContext) {
    try {
      const files = await walk(resolveRoot(ctx));
      return { ok: true as const, details: `${files.length} files under ${path.relative(process.cwd(), resolveRoot(ctx))}` };
    } catch (error) {
      return { ok: false as const, error: (error as Error).message };
    }
  }

  async discover(ctx: ConnectorContext) {
    const root = resolveRoot(ctx);
    const entries = await readdir(root, { withFileTypes: true });
    return entries.filter((e) => e.isDirectory()).map((e) => ({ id: e.name, name: e.name, type: "folder" }));
  }

  async *listChanges(ctx: ConnectorContext): AsyncIterable<ChangePage> {
    const root = resolveRoot(ctx);
    const previous = (ctx.cursor.files ?? {}) as Record<string, string>;
    const current: Record<string, string> = {};
    const upserts: SourceItem[] = [];
    for (const file of (await walk(root)).sort()) {
      const mimeType = mimeTypeForFilename(file);
      if (!mimeType) continue;
      const rel = path.relative(root, file).split(path.sep).join("/");
      const bytes = await readFile(file);
      const hash = sha256(bytes);
      current[rel] = hash;
      if (previous[rel] === hash) continue;
      const meta: Sidecar =
        mimeType === "text/markdown" ? (parseFrontMatter(bytes.toString("utf8")).data as Sidecar) : await readSidecar(file);
      upserts.push({
        sourceItemId: rel,
        title: typeof meta.title === "string" ? meta.title : null,
        sourceUrl: null,
        mimeType,
        sourceVersion: hash,
        modifiedAt: null,
        language: meta.lang === "fr" || meta.lang === "en" ? meta.lang : null,
        metadata: { path: rel, status: meta.status ?? null, effective_date: meta.effective_date ?? null },
      });
    }
    const deletions = Object.keys(previous).filter((rel) => !(rel in current));
    yield { upserts, deletions, cursor: { files: current }, fullListing: true };
  }

  async fetchContent(ctx: ConnectorContext, item: SourceItem): Promise<Uint8Array> {
    return new Uint8Array(await readFile(path.join(resolveRoot(ctx), item.sourceItemId)));
  }

  async getPermissions(ctx: ConnectorContext, item: SourceItem): Promise<string[]> {
    const file = path.join(resolveRoot(ctx), item.sourceItemId);
    const meta: Sidecar =
      item.mimeType === "text/markdown"
        ? (parseFrontMatter(await readFile(file, "utf8")).data as Sidecar)
        : await readSidecar(file);
    const acl = Array.isArray(meta.acl) ? meta.acl.map(String) : ctx.defaultPrincipals;
    return mapSymbolicPrincipals(acl, ctx.organizationId);
  }
}
