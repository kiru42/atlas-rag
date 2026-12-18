/**
 * Connector contract.
 *
 * Every source system (file share, Confluence, SharePoint...) is mapped to the
 * same ingestion contract: items with a stable id, a version marker, content
 * bytes and a list of Atlas principals. The generic sync engine (./sync.ts)
 * handles checkpointing, idempotency, deletion propagation, partial failures
 * and permission updates once for all connectors.
 *
 * Live-query systems (Jira search, Snowflake, FX rates) are *tools*, not
 * document connectors: see src/lib/tools.
 */
import type { SupportedMimeType } from "@/lib/ingestion/extract";

export type ConnectorKind = "filesystem" | "confluence" | "sharepoint";

/** Opaque, connector-owned checkpoint persisted in synchronization_cursors. */
export type SyncCursor = Record<string, unknown>;

export interface SourceItem {
  /** Stable id in the source (page id, drive item id, relative path). */
  sourceItemId: string;
  /** Null when the title should come from the document itself. */
  title: string | null;
  sourceUrl: string | null;
  mimeType: SupportedMimeType;
  /** Version marker: Confluence version number, Graph eTag, file hash. */
  sourceVersion: string;
  modifiedAt: string | null;
  language?: "en" | "fr" | null;
  metadata: Record<string, unknown>;
}

export interface ChangePage {
  upserts: SourceItem[];
  /** sourceItemIds deleted in the source. */
  deletions: string[];
  /** Checkpoint to persist once this page is fully processed. */
  cursor: SyncCursor;
  /** True when the connector enumerated *everything* (enables full-listing deletion detection). */
  fullListing: boolean;
  /**
   * Set on every page of a full re-enumeration that replaces an incremental
   * feed (e.g. Graph delta after 410 Gone): the source no longer reports the
   * deletions that happened meanwhile. The sync engine stamps every item of
   * the pages with `id`; once the page with `complete: true` is processed,
   * documents of the source not stamped with `id` are deleted (mark & sweep).
   */
  resync?: { id: string; complete: boolean };
}

export interface ConnectionInfo {
  baseUrl: string | null;
  authType: "none" | "api_token" | "oauth_client_credentials" | "managed_identity" | "key_pair";
  secretRef: string | null;
}

export interface ConnectorContext {
  organizationId: string;
  dataSourceId: string;
  scope: Record<string, unknown>;
  defaultPrincipals: string[];
  connection: ConnectionInfo | null;
  cursor: SyncCursor;
  signal?: AbortSignal;
  /** Resolves a secret reference (Key Vault in Azure, env var locally). */
  getSecret: (ref: string) => Promise<string>;
  fetch: typeof fetch;
}

export interface ConnectorCapabilities {
  incremental: boolean;
  deletionDetection: "delta" | "full-listing" | "cursor-diff";
  permissions: "per-item" | "source-default";
  changeNotifications: boolean;
}

export interface Connector {
  readonly kind: ConnectorKind;
  readonly capabilities: ConnectorCapabilities;
  readonly requiresCredentials: boolean;
  testConnection(ctx: ConnectorContext): Promise<{ ok: true; details: string } | { ok: false; error: string }>;
  /** Discoverable containers (spaces, sites, drives, folders) for the admin UI. */
  discover(ctx: ConnectorContext): Promise<{ id: string; name: string; type: string }[]>;
  listChanges(ctx: ConnectorContext): AsyncIterable<ChangePage>;
  fetchContent(ctx: ConnectorContext, item: SourceItem): Promise<Uint8Array>;
  /** Atlas principals allowed to read the item (user:/group:/org:). */
  getPermissions(ctx: ConnectorContext, item: SourceItem): Promise<string[]>;
}

/** Credentials rejected: do not retry, surface to an administrator. */
export class ConnectorAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConnectorAuthError";
  }
}
