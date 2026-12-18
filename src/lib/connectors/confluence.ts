/**
 * Confluence Cloud connector — ⚠ requires credentials (not exercised live in
 * this repository; tested against recorded-shape fixtures in
 * tests/unit/connectors-and-tools.test.ts).
 *
 * API: Confluence Cloud REST API v2
 *   GET /wiki/api/v2/spaces?keys=ENG                       → space id
 *   GET /wiki/api/v2/spaces/{id}/pages?body-format=storage → pages (cursor pagination via _links.next)
 *   GET /wiki/api/v2/pages/{id}?body-format=storage        → page body (XHTML "storage" format)
 *   GET /wiki/api/v2/pages/{id}/ancestors                  → parent chain, top to bottom
 *   GET /wiki/api/v2/{pages|folders|...}/{id}/restriction-state → OPEN | EDIT_RESTRICTED | VIEW_RESTRICTED
 *   GET /wiki/api/v2/{pages|folders|...}/{id}/permissions?operation=read → direct readers
 *   GET /wiki/rest/api/group/by-id?id=…                    → group name (v1, not deprecated)
 * Auth: Basic <email:API token> (secret_ref resolves to "email:token") or OAuth 2.0 (3LO).
 *
 * Change detection: page version numbers kept in the cursor; deletions are
 * detected by full listing (pages that disappeared).
 *
 * Permissions (docs/adr/0009): view restrictions are INHERITED in Confluence —
 * a page is readable only by people who can read every view-restricted
 * ancestor. The v2 endpoints return *direct* restrictions only, so Atlas walks
 * the chain (ancestors + the page) and intersects the groups allowed at each
 * view-restricted level. No view restriction anywhere → the data source's
 * default principals (space-level access). Restrictions on individual users
 * are not mapped (no account-id → identity table yet, see docs/STATUS.md), so
 * a level restricted to users only leaves no principal (admins only).
 * Fail closed: if any part of the chain cannot be read (HTTP error, unknown
 * ancestor type, unexpected state), the item gets NO principal. Rejected
 * credentials still stop the sync (ConnectorAuthError).
 */
import { httpJson } from "./http";
import { ConnectorAuthError, type ChangePage, type Connector, type ConnectorContext, type SourceItem } from "./types";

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
interface Ancestor {
  id: string;
  type: string;
}
interface RestrictionState {
  state: string;
}
interface ContentPermission {
  operation: "read" | "update";
  principal: { principalType: "user" | "group"; principalId: string };
}

const ANCESTORS_LIMIT = 250;

/** Ancestor types whose restrictions the v2 API exposes (an `embed` has none: fail closed). */
const CONTENT_PATH: Record<string, string> = {
  page: "pages",
  folder: "folders",
  whiteboard: "whiteboards",
  database: "databases",
};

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
    try {
      const headers = await auth(ctx);
      const get = <T>(path: string) => httpJson<T>(`${base(ctx)}${path}`, { fetch: ctx.fetch, headers, signal: ctx.signal });
      // Ancestors come top to bottom, `limit` at most; the ones above are the
      // ancestors of the first (highest) one returned.
      const chain: Ancestor[] = [{ id: item.sourceItemId, type: "page" }];
      for (let from = chain[0]!; ;) {
        const path = `/wiki/api/v2/${collectionOf(from)}/${from.id}/ancestors?limit=${ANCESTORS_LIMIT}`;
        const batch = (await get<V2List<Ancestor>>(path)).results;
        chain.unshift(...batch);
        if (batch.length < ANCESTORS_LIMIT) break;
        from = batch[0]!;
      }

      let allowed = null as Set<string> | null; // null = no view restriction so far
      for (const level of chain) {
        const groups = await viewRestrictedGroups(get, level);
        if (groups === null) continue;
        allowed = allowed === null ? groups : new Set([...allowed].filter((g) => groups.has(g)));
      }
      if (allowed === null) return ctx.defaultPrincipals; // space-level access
      return [...allowed].map((name) => `group:${name.replace(/[^A-Za-z0-9._@-]/g, "-")}`);
    } catch (error) {
      if (error instanceof ConnectorAuthError) throw error;
      return []; // restriction data unreadable → fail closed (admins only)
    }
  }
}

type Get = <T>(path: string) => Promise<T>;

function collectionOf(level: Ancestor): string {
  const collection = CONTENT_PATH[level.type];
  if (!collection) throw new Error(`no restriction API for content type ${level.type}`);
  return collection;
}

/** Group names allowed to view one level of the chain, or null when that level has no view restriction. */
async function viewRestrictedGroups(get: Get, level: Ancestor): Promise<Set<string> | null> {
  const collection = collectionOf(level);
  const { state } = await get<RestrictionState>(`/wiki/api/v2/${collection}/${level.id}/restriction-state`);
  if (state === "OPEN" || state === "EDIT_RESTRICTED") return null; // edit restrictions are not inherited
  if (state !== "VIEW_RESTRICTED") throw new Error(`unknown restriction state ${state}`);
  const groups = new Set<string>();
  let next: string | undefined = `/wiki/api/v2/${collection}/${level.id}/permissions?operation=read&limit=250`;
  while (next) {
    const page: V2List<ContentPermission> = await get<V2List<ContentPermission>>(next);
    for (const p of page.results) {
      if (p.operation !== "read" || p.principal.principalType !== "group") continue;
      const group = await get<{ name: string }>(`/wiki/rest/api/group/by-id?id=${encodeURIComponent(p.principal.principalId)}`);
      groups.add(group.name);
    }
    next = page._links?.next;
  }
  return groups;
}
