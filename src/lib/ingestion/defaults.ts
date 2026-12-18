/**
 * Starting chunking configurations per document type.
 *
 * These are *starting points*, not optimal values: there is no universal best
 * chunk size. Tune them per corpus: override `ingestion_rules.chunking` on a
 * data source, re-sync it, and compare `npm run eval:retrieval` runs.
 * Rationale: docs/adr/0004-chunking-defaults.md.
 */
import type { ChunkingOptions } from "@/lib/chunking";
import type { SupportedMimeType } from "./extract";

export const CHUNKING_DEFAULTS: Record<SupportedMimeType, ChunkingOptions> = {
  // Structured prose: one section per chunk when it fits; split large sections.
  "text/markdown": { strategy: "markdown", maxTokens: 400, overlapTokens: 60 },
  "text/html": { strategy: "markdown", maxTokens: 400, overlapTokens: 60 },
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": {
    strategy: "markdown",
    maxTokens: 400,
    overlapTokens: 60,
  },
  // Paginated text without reliable headings: page-bounded recursive splitting.
  "application/pdf": { strategy: "recursive", maxTokens: 350, overlapTokens: 50 },
  "text/plain": { strategy: "recursive", maxTokens: 400, overlapTokens: 60 },
  // Tables: rows stay together as long as possible, no overlap (rows are atomic).
  "text/csv": { strategy: "recursive", maxTokens: 300, overlapTokens: 0 },
};

/** Data sources may override the defaults through ingestion_rules.chunking. */
export function chunkingFor(mime: SupportedMimeType, override?: Partial<ChunkingOptions> | null): ChunkingOptions {
  return { ...CHUNKING_DEFAULTS[mime], ...(override ?? {}) } as ChunkingOptions;
}
