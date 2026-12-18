/**
 * Span primitives used by every chunking strategy.
 *
 * Strategies never build strings by concatenation; they compute spans of the
 * source text. `atomize` breaks a span into pieces that each fit the token
 * limit, trying separators from coarse to fine. `mergeAtoms` then greedily
 * packs consecutive pieces back into chunks, adding overlap if requested.
 */
import { countTokens, decodeTokens, encodeTokens } from "./tokens";
import type { Span } from "./types";

/** Coarse → fine. The final fallback is a hard token split. */
export const DEFAULT_SEPARATORS = ["\n\n", "\n", ". ", "? ", "! ", "; ", ", ", " "];

const tokensOf = (text: string, s: Span) => countTokens(text.slice(s.start, s.end));

/** Shrinks a span so it does not start or end with whitespace. */
export function trimSpan(text: string, s: Span): Span | null {
  let { start, end } = s;
  while (start < end && /\s/.test(text[start]!)) start++;
  while (end > start && /\s/.test(text[end - 1]!)) end--;
  return end > start ? { start, end } : null;
}

/** Splits a span into fixed token windows (no structure awareness). */
export function hardSplit(text: string, span: Span, maxTokens: number, overlapTokens = 0): Span[] {
  const slice = text.slice(span.start, span.end);
  const tokens = encodeTokens(slice);
  if (tokens.length <= maxTokens) return [span];
  const step = maxTokens - overlapTokens;
  // Character offset of a token boundary = length of the decoded prefix.
  // Decoding prefixes (not windows) keeps boundaries monotonic even when a
  // multi-byte character straddles two tokens.
  const boundary = (i: number) => (i >= tokens.length ? slice.length : decodeTokens(tokens.slice(0, i)).length);
  const spans: Span[] = [];
  for (let i = 0; i < tokens.length; i += step) {
    const end = Math.min(i + maxTokens, tokens.length);
    spans.push({ start: span.start + boundary(i), end: span.start + boundary(end) });
    if (end === tokens.length) break;
  }
  return spans;
}

/** Recursively splits `span` until every piece fits `maxTokens`. */
export function atomize(text: string, span: Span, maxTokens: number, separators = DEFAULT_SEPARATORS): Span[] {
  if (tokensOf(text, span) <= maxTokens) return [span];
  const slice = text.slice(span.start, span.end);
  const sepIndex = separators.findIndex((s) => slice.includes(s));
  if (sepIndex === -1) return hardSplit(text, span, maxTokens);

  const sep = separators[sepIndex]!;
  const finer = separators.slice(sepIndex + 1);
  const pieces: Span[] = [];
  let cursor = span.start;
  while (cursor < span.end) {
    const found = text.indexOf(sep, cursor);
    // The separator stays attached to the end of the piece it terminates.
    const end = found === -1 || found + sep.length > span.end ? span.end : found + sep.length;
    pieces.push({ start: cursor, end });
    cursor = end;
  }
  return pieces.flatMap((p) => (tokensOf(text, p) <= maxTokens ? [p] : atomize(text, p, maxTokens, finer)));
}

/**
 * Greedily packs consecutive atoms into chunks of at most `maxTokens`.
 * Overlap re-uses whole trailing atoms of the previous chunk (never half a
 * sentence) as long as they fit in `overlapTokens`.
 */
export function mergeAtoms(text: string, atoms: Span[], maxTokens: number, overlapTokens: number): Span[] {
  const chunks: Span[] = [];
  let current: Span[] = [];
  const spanOf = (list: Span[]): Span => ({ start: list[0]!.start, end: list.at(-1)!.end });

  for (const atom of atoms) {
    if (current.length === 0) {
      current = [atom];
      continue;
    }
    if (tokensOf(text, { start: current[0]!.start, end: atom.end }) <= maxTokens) {
      current.push(atom);
      continue;
    }
    chunks.push(spanOf(current));
    let carried: Span[] = [];
    if (overlapTokens > 0) {
      // Walk backwards, never carrying the *whole* previous chunk.
      for (let j = current.length - 1; j > 0; j--) {
        const tail = { start: current[j]!.start, end: current.at(-1)!.end };
        if (tokensOf(text, tail) > overlapTokens) break;
        if (tokensOf(text, { start: current[j]!.start, end: atom.end }) > maxTokens) break;
        carried = current.slice(j);
      }
    }
    current = [...carried, atom];
  }
  if (current.length > 0) chunks.push(spanOf(current));
  return chunks;
}

/** Recursive character/token splitting of one span. */
export function splitRecursive(text: string, span: Span, maxTokens: number, overlapTokens: number): Span[] {
  const atoms = atomize(text, span, maxTokens);
  return mergeAtoms(text, atoms, maxTokens, overlapTokens)
    .map((s) => trimSpan(text, s))
    .filter((s): s is Span => s !== null);
}
