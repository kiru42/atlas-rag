/**
 * Markdown / structure-aware chunking.
 *
 * Every extractor in Atlas produces Markdown-flavoured text (HTML and DOCX are
 * converted, see ingestion/extract), so headings are a reliable structural
 * signal. Rules:
 *   1. A heading starts a new section; its trail becomes `headingPath`.
 *   2. A section that fits the budget is one chunk.
 *   3. A larger section is split on blank lines *outside fenced code blocks*
 *      (code fences and tables are kept together when they fit), then
 *      recursively if a single block is still too big.
 *   4. Heading-only sections are skipped: the heading survives in the
 *      `headingPath` of the sections below it.
 */
import { atomize, mergeAtoms, trimSpan } from "./spans";
import { countTokens } from "./tokens";
import type { Span } from "./types";

export interface Section extends Span {
  headingPath: string[];
}

const FENCE = /^\s{0,3}(```|~~~)/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/;

interface Line {
  start: number;
  end: number; // exclusive, includes the trailing "\n" when present
  text: string;
  inFence: boolean; // true for lines inside a fence, including the fence markers
}

function linesOf(text: string, span: Span): Line[] {
  const lines: Line[] = [];
  let cursor = span.start;
  let inFence = false;
  while (cursor < span.end) {
    const nl = text.indexOf("\n", cursor);
    const end = nl === -1 || nl >= span.end ? span.end : nl + 1;
    const lineText = text.slice(cursor, end).replace(/\r?\n$/, "");
    const isFence = FENCE.test(lineText);
    lines.push({ start: cursor, end, text: lineText, inFence: inFence || isFence });
    if (isFence) inFence = !inFence;
    cursor = end;
  }
  return lines;
}

/** Splits a span into heading-delimited sections. */
export function parseSections(text: string, span: Span = { start: 0, end: text.length }): Section[] {
  const sections: Section[] = [];
  const trail: { level: number; title: string }[] = [];
  let current: Section = { start: span.start, end: span.start, headingPath: [] };

  for (const line of linesOf(text, span)) {
    const heading = line.inFence ? null : HEADING.exec(line.text);
    if (heading) {
      current.end = line.start;
      sections.push(current);
      const level = heading[1]!.length;
      while (trail.length > 0 && trail.at(-1)!.level >= level) trail.pop();
      trail.push({ level, title: heading[2]!.trim() });
      current = { start: line.start, end: line.end, headingPath: trail.map((t) => t.title) };
    } else {
      current.end = line.end;
    }
  }
  sections.push(current);

  return sections.filter((s) => {
    const body = text.slice(s.start, s.end).split("\n");
    if (HEADING.test(body[0] ?? "")) body.shift();
    return body.join("\n").trim().length > 0;
  });
}

/** Blank-line separated blocks, never cutting through a fenced block. */
export function markdownBlocks(text: string, span: Span): Span[] {
  const blocks: Span[] = [];
  let blockStart: number | null = null;
  for (const line of linesOf(text, span)) {
    const blank = line.text.trim() === "" && !line.inFence;
    if (blank) {
      if (blockStart !== null) blocks.push({ start: blockStart, end: line.start });
      blockStart = null;
    } else if (blockStart === null) {
      blockStart = line.start;
    }
  }
  if (blockStart !== null) blocks.push({ start: blockStart, end: span.end });
  return blocks;
}

export interface MarkdownChunkSpan extends Span {
  headingPath: string[];
}

export function chunkMarkdown(text: string, span: Span, maxTokens: number, overlapTokens: number): MarkdownChunkSpan[] {
  const out: MarkdownChunkSpan[] = [];
  for (const section of parseSections(text, span)) {
    const trimmed = trimSpan(text, section);
    if (!trimmed) continue;
    if (countTokens(text.slice(trimmed.start, trimmed.end)) <= maxTokens) {
      out.push({ ...trimmed, headingPath: section.headingPath });
      continue;
    }
    // Oversized section: blocks first, then recursive splitting per block.
    const atoms = markdownBlocks(text, trimmed).flatMap((b) => atomize(text, b, maxTokens));
    for (const piece of mergeAtoms(text, atoms, maxTokens, overlapTokens)) {
      const t = trimSpan(text, piece);
      if (t) out.push({ ...t, headingPath: section.headingPath });
    }
  }
  return out;
}
