/**
 * Chunking contracts shared by every strategy.
 *
 * A chunk is a span of the *normalized* document text: `startOffset` and
 * `endOffset` always satisfy `text.slice(start, end) === content`. Keeping real
 * offsets (instead of re-joined strings) is what makes previews, highlighting
 * and citation checks trustworthy.
 */
import { z } from "zod";

export type ChunkKind = "leaf" | "parent" | "child";

export interface Chunk {
  index: number;
  kind: ChunkKind;
  /** For `child` chunks: index of the parent chunk in the same output. */
  parentIndex: number | null;
  content: string;
  tokenCount: number;
  /** Markdown heading trail, e.g. ["Remote Work Policy", "Equipment"]. */
  headingPath: string[];
  startOffset: number;
  endOffset: number;
  /** 1-based page number for paginated sources (PDF), otherwise null. */
  pageNumber: number | null;
}

export interface SourcePage {
  pageNumber: number;
  text: string;
}

export interface ChunkingInput {
  text: string;
  /** When present, `text` must equal pages.map(p => p.text).join("\n\n"). */
  pages?: SourcePage[];
}

export const chunkingOptionsSchema = z
  .object({
    strategy: z.enum(["fixed-token", "recursive", "markdown", "parent-child"]),
    /** Upper bound per chunk (per child for parent-child). */
    maxTokens: z.number().int().min(16).max(8000),
    overlapTokens: z.number().int().min(0),
    /** Parent size for parent-child chunking. */
    parentMaxTokens: z.number().int().min(16).max(8000).optional(),
  })
  .refine((o) => o.overlapTokens < o.maxTokens, { message: "overlapTokens must be smaller than maxTokens" });

export type ChunkingOptions = z.infer<typeof chunkingOptionsSchema>;

/** Internal: a half-open span [start, end) of the source text. */
export interface Span {
  start: number;
  end: number;
}
