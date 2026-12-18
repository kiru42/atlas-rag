/**
 * Confluence Cloud connector — ⚠ requires credentials (not exercised live in
 * this repository; tested against recorded-shape fixtures in
 * tests/unit/connectors-and-tools.test.ts).
 *
 * API: Confluence Cloud REST API v2
 *   GET /wiki/api/v2/spaces?keys=ENG                       → space id
 *   GET /wiki/api/v2/spaces/{id}/pages?body-format=storage → pages (cursor pagination via _links.next)
 *   GET /wiki/api/v2/pages/{id}?body-format=storage        → page body (XHTML "storage" format)
 *   GET /wiki/rest/api/content/{id}/restriction/byOperation/read (v1) → read restrictions
 * Auth: Basic <email:API token> (secret_ref resolves to "email:token") or OAuth 2.0 (3LO).
 *
 * Change detection: page version numbers kept in the cursor; deletions are
 * detected by full listing (pages that disappeared). Permissions: page read
 * restrictions on groups map to `group:<name>`; pages without restrictions get
 * the data source's default principals (space-level access). Pages restricted
 * to individual users only are fail-closed (no principal → admins only),
 * because Atlas cannot map Atlassian account ids to identities without an
 * identity-mapping table (see docs/STATUS.md).
 */
import { httpJson } from "./http";
import type { ChangePage, Connector, ConnectorContext, SourceItem } from "./types";

interface V2Page {
  id: string;
  title: string;
  status: string;
  parentId?: string | null;
  version: { number: number; createdAt?: string };
  _links?: { webui?: string };
}
interface V2List<T> {
  results: T[];
  _links?: { next?: string; base?: string };
}
interface Restrictions {
  restrictions: { user?: { results: { accountId: string }[] }; group?: { results: { name: string }[] } };
}

async function auth(ctx: ConnectorContext): Promise<Record<string, string>> {
  if (!ctx.connection?.secretRef) throw new Error("Confluence connection requires secret_ref (email:api_token)");
  const secret = await ctx.getSecret(ctx.connection.secretRef);
  return { Authorization: `Basic ${Buffer.from(secret).toString("base64")}` };
}

function base(ctx: ConnectorContext): string {
  if (!ctx.connection?.baseUrl) throw new Error("Confluence connection requires base_url (https://<site>.atlassian.net)");
  return ctx.connection.baseUrl.replace(/\/$/, "");
}

export class ConfluenceConnector implements Connector {
  readonly kind = "confluence" as const;
  readonly requiresCredentials = true;
  readonly capabilities = {
    incremental: true,
    deletionDetection: "full-listing",
    permissions: "per-item",
    changeNotifications: true,
  } as const;

  async testConnection(ctx: ConnectorContext) {
    try {
      const r = await httpJson<V2List<{ key: string }>>(`${base(ctx)}/wiki/api/v2/spaces?limit=1`, {
        fetch: ctx.fetch,
        headers: await auth(ctx),
        retries: 0,
      });
      return { ok: true as const, details: `reachable, ${r.results.length > 0 ? "spaces visible" : "no space visible"}` };
    } catch (error) {
      return { ok: false as const, error: (error as Error).message };
    }
  }

  async discover(ctx: ConnectorContext) {
    const r = await httpJson<V2List<{ id: string; key: string; name: string }>>(`${base(ctx)}/wiki/api/v2/spaces?limit=250`, {
      fetch: ctx.fetch,
      headers: await auth(ctx),
    });
    return r.results.map((s) => ({ id: s.key, name: s.name, type: "space" }));
  }

  async *listChanges(ctx: ConnectorContext): AsyncIterable<ChangePage> {
    const headers = await auth(ctx);
    const spaceKeys = (ctx.scope.spaceKeys as string[] | undefined) ?? [];
    const previous = (ctx.cursor.pages ?? {}) as Record<string, number>;
    const seen: Record<string, number> = {};
    const upserts: SourceItem[] = [];

    for (const key of spaceKeys) {
      const spaces = await httpJson<V2List<{ id: string }>>(`${base(ctx)}/wiki/api/v2/spaces?keys=${encodeURIComponent(key)}`, {
        fetch: ctx.fetch,
        headers,
        signal: ctx.signal,
      });
      const spaceId = spaces.results[0]?.id;
      if (!spaceId) continue;
      let next: string | undefined = `/wiki/api/v2/spaces/${spaceId}/pages?limit=50&status=current`;
      while (next) {
        const page: V2List<V2Page> = await httpJson<V2List<V2Page>>(`${base(ctx)}${next}`, {
          fetch: ctx.fetch,
          headers,
          signal: ctx.signal,
        });
        for (const p of page.results) {
          seen[p.id] = p.version.number;
          if (previous[p.id] === p.version.number) continue;
          upserts.push({
            sourceItemId: p.id,
            title: p.title,
            sourceUrl: p._links?.webui ? `${base(ctx)}/wiki${p._links.webui}` : null,
            mimeType: "text/html",
            sourceVersion: String(p.version.number),
            modifiedAt: p.version.createdAt ?? null,
            metadata: { spaceKey: key, parentId: p.parentId ?? null, confluenceVersion: p.version.number },
          });
        }
        next = page._links?.next;
      }
    }
    const deletions = Object.keys(previous).filter((id) => !(id in seen));
    yield { upserts, deletions, cursor: { pages: seen }, fullListing: true };
  }

  async fetchContent(ctx: ConnectorContext, item: SourceItem): Promise<Uint8Array> {
    const page = await httpJson<{ title: string; body: { storage: { value: string } } }>(
      `${base(ctx)}/wiki/api/v2/pages/${item.sourceItemId}?body-format=storage`,
      { fetch: ctx.fetch, headers: await auth(ctx), signal: ctx.signal },
    );
    // Storage format is XHTML: wrap it so the HTML extractor keeps the title.
    return new TextEncoder().encode(
      `<html><head><title>${page.title}</title></head><body><h1>${page.title}</h1>${page.body.storage.value}</body></html>`,
    );
  }

  async getPermissions(ctx: ConnectorContext, item: SourceItem): Promise<string[]> {
    const r = await httpJson<Restrictions>(
      `${base(ctx)}/wiki/rest/api/content/${item.sourceItemId}/restriction/byOperation/read`,
      {
        fetch: ctx.fetch,
        headers: await auth(ctx),
        signal: ctx.signal,
      },
    );
    const groups = r.restrictions.group?.results ?? [];
    const users = r.restrictions.user?.results ?? [];
    if (groups.length === 0 && users.length === 0) return ctx.defaultPrincipals; // inherits space access
    return groups.map((g) => `group:${g.name.replace(/[^A-Za-z0-9._@-]/g, "-")}`); // user-only restrictions → fail closed
  }
}
