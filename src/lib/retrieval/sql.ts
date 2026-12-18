/**
 * Retrieval SQL — native PostgreSQL, executed inside a tenant transaction.
 *
 * Authorization happens HERE, before any text can reach a model:
 *   1. tenant isolation      explicit organization_id predicate (+ RLS backstop)
 *   2. document ACL          explicit EXISTS on document_permissions (+ RLS backstop)
 *   3. version visibility    only documents.current_version_id chunks
 * Principal names are not unique across tenants (group:engineering exists in
 * several organizations), so the ACL EXISTS alone is not a tenant boundary.
 * Filtering after generation would be too late: the model would already have
 * read the unauthorized text.
 */
import type { Tx } from "@/lib/db/tenant";

export interface SearchFilters {
  language?: "en" | "fr";
  dataSourceId?: string;
  documentIds?: string[];
  /** Exclude documents whose metadata.status is e.g. "superseded" or "draft". */
  excludeStatuses?: string[];
}

export interface RetrievedChunk {
  chunkId: string;
  documentId: string;
  documentVersionId: string;
  parentChunkId: string | null;
  title: string;
  headingPath: string;
  content: string;
  contentHash: string;
  tokenCount: number;
  pageNumber: number | null;
  sourceUrl: string | null;
  language: string | null;
  documentStatus: string | null;
  effectiveDate: string | null;
  score: number;
}

const SELECT_CHUNK = `
  c.id AS "chunkId", c.document_id AS "documentId", c.document_version_id AS "documentVersionId",
  c.parent_chunk_id AS "parentChunkId", d.title, c.heading_path AS "headingPath", c.content,
  c.content_sha256 AS "contentHash", c.token_count AS "tokenCount", c.page_number AS "pageNumber",
  d.source_url AS "sourceUrl", c.language, d.metadata->>'status' AS "documentStatus",
  d.metadata->>'effective_date' AS "effectiveDate"`;

/** WHERE fragment shared by every retrieval query. Parameters start at $start. */
function visibility(
  organizationId: string,
  principals: string[],
  filters: SearchFilters,
  start: number,
): { sql: string; params: unknown[] } {
  const params: unknown[] = [principals, organizationId];
  const clauses = [
    `d.organization_id = $${start + 1}::uuid`,
    `c.organization_id = $${start + 1}::uuid`,
    "d.current_version_id = c.document_version_id",
    "d.status = 'active'",
    "c.kind <> 'parent'",
    `EXISTS (SELECT 1 FROM document_permissions p WHERE p.document_id = d.id AND p.principal = ANY($${start}::text[]))`,
  ];
  if (filters.language) {
    params.push(filters.language);
    clauses.push(`c.language = $${start + params.length - 1}`);
  }
  if (filters.dataSourceId) {
    params.push(filters.dataSourceId);
    clauses.push(`d.data_source_id = $${start + params.length - 1}`);
  }
  if (filters.documentIds?.length) {
    params.push(filters.documentIds);
    clauses.push(`d.id = ANY($${start + params.length - 1}::uuid[])`);
  }
  if (filters.excludeStatuses?.length) {
    params.push(filters.excludeStatuses);
    clauses.push(`coalesce(d.metadata->>'status', '') <> ALL($${start + params.length - 1}::text[])`);
  }
  return { sql: clauses.join("\n    AND "), params };
}

/**
 * pgvector cannot HNSW-index `vector` above 2,000 dimensions; larger models
 * are indexed (and therefore queried) as `halfvec` (up to 4,000).
 */
export function vectorCast(dimensions: number): string {
  if (!Number.isInteger(dimensions) || dimensions <= 0 || dimensions > 4000)
    throw new Error(`unsupported dimensions ${dimensions}`);
  return dimensions > 2000 ? `halfvec(${dimensions})` : `vector(${dimensions})`;
}

export interface VectorSearchParams {
  embedding: number[];
  modelKey: string;
  dimensions: number;
  k: number;
  /** Tenant of the caller: filtered explicitly, not only by RLS. */
  organizationId: string;
  principals: string[];
  filters?: SearchFilters;
  /** HNSW candidate list size; higher = better recall, slower. pgvector default 40. */
  efSearch?: number;
}

export async function vectorSearch(tx: Tx, p: VectorSearchParams): Promise<RetrievedChunk[]> {
  const cast = vectorCast(p.dimensions);
  // Iterative index scans (pgvector ≥ 0.8) keep scanning the HNSW graph when
  // filters (ACL, language...) discard candidates, instead of returning fewer
  // than k rows. relaxed_order trades exact distance ordering for speed; the
  // outer ORDER BY restores it.
  await tx.client.query(`SET LOCAL hnsw.ef_search = ${Math.max(p.k, p.efSearch ?? 100)}`);
  await tx.client.query("SET LOCAL hnsw.iterative_scan = relaxed_order");
  const v = visibility(p.organizationId, p.principals, p.filters ?? {}, 4);
  // <=> is cosine DISTANCE (0 = same direction, 2 = opposite).
  // cosine similarity = 1 - distance. Not a calibrated probability.
  const sql = `
    SELECT ${SELECT_CHUNK}, 1 - (e.embedding::${cast} <=> $1::${cast}) AS score
    FROM embeddings e
    JOIN document_chunks c ON c.id = e.chunk_id
    JOIN documents d ON d.id = c.document_id
    WHERE e.model_key = $2
    AND ${v.sql}
    ORDER BY e.embedding::${cast} <=> $1::${cast}
    LIMIT $3`;
  const r = await tx.client.query<RetrievedChunk>(sql, [`[${p.embedding.join(",")}]`, p.modelKey, p.k, ...v.params]);
  return r.rows.map((row) => ({ ...row, score: Number(row.score) }));
}

/** Words for the language-aware configs; identifiers for the 'simple' config. */
export function buildTsQueries(query: string): { words: string | null; identifiers: string | null } {
  const tokens = query.match(/[\p{L}\p{N}][\p{L}\p{N}._-]*/gu) ?? [];
  const words = [...new Set(tokens.filter((t) => /^\p{L}+$/u.test(t) && t.length > 1).map((t) => t.toLowerCase()))];
  // Error codes, ticket keys, versions, acronyms: exact-match material. Quoted
  // lexemes go through the same parser as the documents ("ATL-1423" → 'atl' <-> '-1423').
  const identifiers = [...new Set(tokens.filter((t) => /\d/.test(t) || /^[A-Z]{2,}$/.test(t) || t.includes("-")))]
    .map((t) => t.replace(/[._-]+$/, "").toLowerCase())
    .filter((t) => t.length > 0)
    .map((t) => `'${t}'`);
  return {
    words: words.length ? words.join(" | ") : null,
    identifiers: identifiers.length ? identifiers.join(" | ") : null,
  };
}

export interface KeywordSearchParams {
  query: string;
  k: number;
  /** Tenant of the caller: filtered explicitly, not only by RLS. */
  organizationId: string;
  principals: string[];
  filters?: SearchFilters;
}

export async function keywordSearch(tx: Tx, p: KeywordSearchParams): Promise<RetrievedChunk[]> {
  const { words, identifiers } = buildTsQueries(p.query);
  if (!words && !identifiers) return [];
  const v = visibility(p.organizationId, p.principals, p.filters ?? {}, 4);
  // OR-ed tsqueries: English stems, French stems, raw identifiers. ts_rank_cd
  // rewards proximity; normalization 32 maps rank to rank/(rank+1).
  const sql = `
    WITH q AS (
      SELECT (CASE WHEN $1::text IS NULL THEN ''::tsquery ELSE to_tsquery('english', $1) || to_tsquery('french', $1) END)
          || (CASE WHEN $2::text IS NULL THEN ''::tsquery ELSE to_tsquery('simple', $2) END) AS query
    )
    SELECT ${SELECT_CHUNK}, ts_rank_cd(c.tsv, q.query, 32) AS score
    FROM q, document_chunks c
    JOIN documents d ON d.id = c.document_id
    WHERE c.tsv @@ q.query
    AND ${v.sql}
    ORDER BY score DESC, c.id
    LIMIT $3`;
  const r = await tx.client.query<RetrievedChunk>(sql, [words, identifiers, p.k, ...v.params]);
  return r.rows.map((row) => ({ ...row, score: Number(row.score) }));
}

/** Parent-document retrieval: the larger parent text for matched children. */
export async function loadParents(
  tx: Tx,
  parentIds: string[],
): Promise<Map<string, { content: string; tokenCount: number; contentHash: string }>> {
  if (parentIds.length === 0) return new Map();
  const r = await tx.client.query<{ id: string; content: string; token_count: number; content_sha256: string }>(
    "SELECT id, content, token_count, content_sha256 FROM document_chunks WHERE id = ANY($1::uuid[])",
    [parentIds],
  );
  return new Map(r.rows.map((x) => [x.id, { content: x.content, tokenCount: x.token_count, contentHash: x.content_sha256 }]));
}
