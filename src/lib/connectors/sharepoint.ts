/**
 * SharePoint / OneDrive connector via Microsoft Graph — ⚠ requires an Entra
 * app registration or managed identity with Graph application permissions
 * (Sites.Selected recommended over Sites.Read.All). Tested with fixtures only.
 *
 * API (Graph v1.0):
 *   GET /drives/{drive-id}/root/delta                → changes, @odata.nextLink / @odata.deltaLink
 *   GET /drives/{drive-id}/items/{item-id}/content   → file bytes (302 to a pre-authenticated URL)
 *   GET /drives/{drive-id}/items/{item-id}/permissions
 * Token: client credentials, scope https://graph.microsoft.com/.default.
 *
 * Incremental sync: the deltaLink is the checkpoint. Deleted items carry a
 * `deleted` facet. The `Prefer: deltashowsharingchanges` header asks Graph to
 * also report permission-only changes. Change notifications (webhooks) can
 * trigger a sync early; the delta query remains the source of truth.
 */
import { ClientSecretCredential, DefaultAzureCredential, type TokenCredential } from "@azure/identity";
import { mimeTypeForFilename } from "@/lib/ingestion/extract";
import { httpBytes, httpJson } from "./http";
import type { ChangePage, Connector, ConnectorContext, SourceItem } from "./types";

const GRAPH = "https://graph.microsoft.com/v1.0";
const SCOPE = "https://graph.microsoft.com/.default";

interface DriveItem {
  id: string;
  name: string;
  eTag?: string;
  cTag?: string;
  webUrl?: string;
  lastModifiedDateTime?: string;
  file?: { mimeType?: string };
  folder?: unknown;
  deleted?: { state?: string };
}
interface DeltaPage {
  value: DriveItem[];
  "@odata.nextLink"?: string;
  "@odata.deltaLink"?: string;
}
interface Permission {
  roles: string[];
  grantedToV2?: { user?: { id: string }; group?: { id: string }; siteGroup?: { displayName: string } };
  grantedToIdentitiesV2?: { user?: { id: string }; group?: { id: string } }[];
  link?: { scope?: "anonymous" | "organization" | "users" };
}

export type TokenProvider = () => Promise<string>;

export async function graphTokenProvider(ctx: ConnectorContext): Promise<TokenProvider> {
  let credential: TokenCredential;
  if (ctx.connection?.authType === "oauth_client_credentials") {
    // secret_ref resolves to "<tenantId>:<clientId>:<clientSecret>"
    const [tenantId, clientId, clientSecret] = (await ctx.getSecret(ctx.connection.secretRef!)).split(":");
    credential = new ClientSecretCredential(tenantId!, clientId!, clientSecret!);
  } else {
    credential = new DefaultAzureCredential(); // managed identity in Azure
  }
  return async () => (await credential.getToken(SCOPE))!.token;
}

export class SharePointConnector implements Connector {
  readonly kind = "sharepoint" as const;
  readonly requiresCredentials = true;
  readonly capabilities = {
    incremental: true,
    deletionDetection: "delta",
    permissions: "per-item",
    changeNotifications: true,
  } as const;

  constructor(private readonly tokenProviderFactory: (ctx: ConnectorContext) => Promise<TokenProvider> = graphTokenProvider) {}

  private async headers(ctx: ConnectorContext) {
    const token = await (await this.tokenProviderFactory(ctx))();
    return { Authorization: `Bearer ${token}` };
  }

  private driveId(ctx: ConnectorContext): string {
    const id = ctx.scope.driveId;
    if (typeof id !== "string" || !id) throw new Error("SharePoint data source requires scope.driveId");
    return id;
  }

  async testConnection(ctx: ConnectorContext) {
    try {
      const d = await httpJson<{ name: string }>(`${GRAPH}/drives/${this.driveId(ctx)}`, {
        fetch: ctx.fetch,
        headers: await this.headers(ctx),
        retries: 0,
      });
      return { ok: true as const, details: `drive "${d.name}" reachable` };
    } catch (error) {
      return { ok: false as const, error: (error as Error).message };
    }
  }

  async discover(ctx: ConnectorContext) {
    const siteId = ctx.scope.siteId;
    if (typeof siteId !== "string") return [];
    const r = await httpJson<{ value: { id: string; name: string }[] }>(`${GRAPH}/sites/${siteId}/drives`, {
      fetch: ctx.fetch,
      headers: await this.headers(ctx),
    });
    return r.value.map((d) => ({ id: d.id, name: d.name, type: "drive" }));
  }

  async *listChanges(ctx: ConnectorContext): AsyncIterable<ChangePage> {
    const headers = { ...(await this.headers(ctx)), Prefer: "deltashowsharingchanges" };
    let url: string | undefined =
      (ctx.cursor.deltaLink as string | undefined) ?? `${GRAPH}/drives/${this.driveId(ctx)}/root/delta`;
    while (url) {
      const page: DeltaPage = await httpJson<DeltaPage>(url, { fetch: ctx.fetch, headers, signal: ctx.signal });
      const upserts: SourceItem[] = [];
      const deletions: string[] = [];
      for (const item of page.value) {
        if (item.deleted) {
          deletions.push(item.id);
          continue;
        }
        const mimeType = item.file ? mimeTypeForFilename(item.name) : null;
        if (!mimeType) continue; // folders and unsupported formats
        upserts.push({
          sourceItemId: item.id,
          title: item.name.replace(/\.[^.]+$/, ""),
          sourceUrl: item.webUrl ?? null,
          mimeType,
          sourceVersion: item.cTag ?? item.eTag ?? item.lastModifiedDateTime ?? "unknown",
          modifiedAt: item.lastModifiedDateTime ?? null,
          metadata: { driveId: this.driveId(ctx) },
        });
      }
      // Checkpoint: the nextLink lets an interrupted sync resume mid-enumeration;
      // the final deltaLink is used for the next incremental run.
      const cursor = page["@odata.deltaLink"] ? { deltaLink: page["@odata.deltaLink"] } : { deltaLink: page["@odata.nextLink"] };
      yield { upserts, deletions, cursor, fullListing: false };
      url = page["@odata.nextLink"];
    }
  }

  async fetchContent(ctx: ConnectorContext, item: SourceItem): Promise<Uint8Array> {
    return httpBytes(`${GRAPH}/drives/${this.driveId(ctx)}/items/${item.sourceItemId}/content`, {
      fetch: ctx.fetch,
      headers: await this.headers(ctx),
      signal: ctx.signal,
    });
  }

  async getPermissions(ctx: ConnectorContext, item: SourceItem): Promise<string[]> {
    const r = await httpJson<{ value: Permission[] }>(
      `${GRAPH}/drives/${this.driveId(ctx)}/items/${item.sourceItemId}/permissions`,
      {
        fetch: ctx.fetch,
        headers: await this.headers(ctx),
        signal: ctx.signal,
      },
    );
    const principals = new Set<string>();
    for (const p of r.value) {
      if (!p.roles.some((role) => ["read", "write", "owner"].includes(role))) continue;
      // Organization-wide sharing links → everyone in the tenant. Anonymous
      // links are deliberately NOT mapped: Atlas never widens access.
      if (p.link?.scope === "organization") principals.add(`org:${ctx.organizationId}`);
      const grants = [p.grantedToV2, ...(p.grantedToIdentitiesV2 ?? [])];
      for (const g of grants) {
        if (g?.user?.id) principals.add(`user:${g.user.id}`); // Entra object id
        if (g?.group?.id) principals.add(`group:${g.group.id}`); // Entra group object id
      }
    }
    return [...principals];
  }
}
