/**
 * chunkDocument — single entry point used by the ingestion pipeline, the
 * admin chunk inspector and the evaluation scripts.
 *
 * Strategy cheat-sheet (defaults live in ./defaults.ts, rationale in
 * docs/adr/0004-chunking-defaults.md):
 *   fixed-token   baseline only; cuts mid-sentence, ignores structure.
 *   recursive     plain text, PDF pages, transcripts.
 *   markdown      Markdown/HTML/DOCX: section-aware, heading trail kept.
 *   parent-child  embed small children, give the LLM their larger parent.
 */
import { chunkMarkdown } from "./markdown";
import { hardSplit, splitRecursive } from "./spans";
import { countTokens } from "./tokens";
import { chunkingOptionsSchema, type Chunk, type ChunkingInput, type ChunkingOptions, type Span } from "./types";

export type { Chunk, ChunkingInput, ChunkingOptions, SourcePage } from "./types";

interface Piece extends Span {
  headingPath: string[];
  kind: Chunk["kind"];
  parentPiece: number | null;
  exactTokens?: number;
}

/** Page spans inside the joined text (pages are joined with "\n\n"). */
function pageSpans(input: ChunkingInput): { span: Span; pageNumber: number | null }[] {
  if (!input.pages || input.pages.length === 0) return [{ span: { start: 0, end: input.text.length }, pageNumber: null }];
  const spans: { span: Span; pageNumber: number }[] = [];
  let offset = 0;
  for (const page of input.pages) {
    spans.push({ span: { start: offset, end: offset + page.text.length }, pageNumber: page.pageNumber });
    offset += page.text.length + 2;
  }
  if (offset - 2 !== input.text.length) throw new Error("pages do not match text: expected text === pages.join('\\n\\n')");
  return spans;
}

function piecesFor(text: string, span: Span, o: ChunkingOptions): Piece[] {
  switch (o.strategy) {
    case "fixed-token":
      return hardSplit(text, span, o.maxTokens, o.overlapTokens).map((s, i, all) => ({
        ...s,
        headingPath: [],
        kind: "leaf",
        parentPiece: null,
        // Windows are exact token counts; re-counting the char slice could
        // differ by one because BPE merges across window boundaries.
        exactTokens: i < all.length - 1 ? o.maxTokens : undefined,
      }));
    case "recursive":
      return splitRecursive(text, span, o.maxTokens, o.overlapTokens).map((s) => ({
        ...s,
        headingPath: [],
        kind: "leaf",
        parentPiece: null,
      }));
    case "markdown":
      return chunkMarkdown(text, span, o.maxTokens, o.overlapTokens).map((s) => ({ ...s, kind: "leaf", parentPiece: null }));
    case "parent-child": {
      const pieces: Piece[] = [];
      const parents = chunkMarkdown(text, span, o.parentMaxTokens ?? 1024, 0);
      for (const parent of parents) {
        const parentPos = pieces.length;
        pieces.push({ ...parent, kind: "parent", parentPiece: null });
        for (const child of splitRecursive(text, parent, o.maxTokens, o.overlapTokens)) {
          pieces.push({ ...child, headingPath: parent.headingPath, kind: "child", parentPiece: parentPos });
        }
      }
      return pieces;
    }
  }
}

export function chunkDocument(input: ChunkingInput, options: ChunkingOptions): Chunk[] {
  const o = chunkingOptionsSchema.parse(options);
  const chunks: Chunk[] = [];
  for (const { span, pageNumber } of pageSpans(input)) {
    const base = chunks.length;
    for (const piece of piecesFor(input.text, span, o)) {
      const content = input.text.slice(piece.start, piece.end);
      chunks.push({
        index: chunks.length,
        kind: piece.kind,
        parentIndex: piece.parentPiece === null ? null : base + piece.parentPiece,
        content,
        tokenCount: piece.exactTokens ?? countTokens(content),
        headingPath: piece.headingPath,
        startOffset: piece.start,
        endOffset: piece.end,
        pageNumber,
      });
    }
  }
  return chunks;
}
