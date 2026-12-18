/**
 * Citation validation.
 *
 * The prompt numbers every piece of evidence ([1], [2], ...). After
 * generation we check, deterministically:
 *   - every marker points to evidence that was actually in the prompt
 *     (models do invent "[7]" when only 5 sources exist);
 *   - every factual sentence carries at least one marker;
 *   - every number in a cited sentence appears in the cited evidence;
 *   - the words of a cited sentence overlap the cited evidence (a weak but
 *     cheap groundedness signal — not a proof of entailment).
 * An explicit abstention is a valid answer without citations.
 */
import { contentTerms, extractNumbers } from "@/lib/text/terms";

export interface CitableSource {
  ordinal: number;
  id: string;
  content: string;
}

export interface UnsupportedSentence {
  sentence: string;
  ordinals: number[];
  support: number;
  missingNumbers: string[];
}

export interface CitationReport {
  /** Valid ordinals, unique, in order of first appearance. */
  cited: number[];
  /** Ordinals that do not match any provided source. */
  invalid: number[];
  uncitedSentences: string[];
  unsupportedSentences: UnsupportedSentence[];
  isAbstention: boolean;
  valid: boolean;
}

const MARKER_GROUP = /\[(\d+(?:\s*,\s*\d+)*)\]/g;

export const ABSTENTION_PATTERNS = [
  /\bI (?:don't|do not) have enough information\b/i,
  /\bJe ne dispose pas d['’]informations suffisantes\b/i,
  /\bje n['’]ai pas (?:assez|suffisamment) d['’]informations\b/i,
];

export function isAbstention(text: string): boolean {
  return ABSTENTION_PATTERNS.some((p) => p.test(text));
}

export function extractCitationMarkers(text: string): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(MARKER_GROUP)) {
    // "array[0]" is code, not a citation: require a non-word char before "[".
    const before = m.index === 0 ? " " : text[m.index - 1]!;
    if (/\w/.test(before)) continue;
    for (const n of m[1]!.split(",")) {
      const v = Number(n.trim());
      if (v > 0) out.push(v);
    }
  }
  return out;
}

/** Splits an answer into checkable sentences, skipping headings and labels. */
export function splitSentences(text: string): string[] {
  return text
    .split(/\n+/)
    .map((line) => line.replace(/^\s*(?:[-*+]|\d+\.)\s+/, "").trim())
    .filter((line) => line.length > 0 && !line.startsWith("#") && !/^\*\*[^*]+\*\*:?$/.test(line) && !line.endsWith(":"))
    .flatMap((line) => line.split(/(?<=[.!?])\s+(?=[A-ZÀ-Ý0-9*])/u))
    .map((s) => s.trim())
    .filter((s) => s.split(/\s+/).length >= 4);
}

export function validateCitations(
  answer: string,
  sources: CitableSource[],
  options: { minSupport?: number } = {},
): CitationReport {
  const minSupport = options.minSupport ?? 0.5;
  const byOrdinal = new Map(sources.map((s) => [s.ordinal, s]));
  const markers = extractCitationMarkers(answer);
  const cited = [...new Set(markers.filter((m) => byOrdinal.has(m)))];
  const invalid = [...new Set(markers.filter((m) => !byOrdinal.has(m)))];
  const abstained = isAbstention(answer);

  const uncitedSentences: string[] = [];
  const unsupportedSentences: UnsupportedSentence[] = [];

  if (!abstained) {
    for (const sentence of splitSentences(answer)) {
      const ordinals = [...new Set(extractCitationMarkers(sentence))].filter((o) => byOrdinal.has(o));
      if (ordinals.length === 0) {
        if (extractCitationMarkers(sentence).length === 0) uncitedSentences.push(sentence);
        continue;
      }
      const evidence = ordinals.map((o) => byOrdinal.get(o)!.content).join("\n");
      const bare = sentence.replace(MARKER_GROUP, " ");
      const terms = contentTerms(bare);
      const evidenceTerms = new Set(contentTerms(evidence));
      const support = terms.length === 0 ? 1 : terms.filter((t) => evidenceTerms.has(t)).length / terms.length;
      const evidenceNumbers = new Set(extractNumbers(evidence));
      const missingNumbers = extractNumbers(bare).filter((n) => !evidenceNumbers.has(n));
      if (support < minSupport || missingNumbers.length > 0) {
        unsupportedSentences.push({ sentence, ordinals, support: Math.round(support * 100) / 100, missingNumbers });
      }
    }
  }

  const valid =
    invalid.length === 0 && uncitedSentences.length === 0 && unsupportedSentences.length === 0 && (abstained || cited.length > 0);
  return { cited, invalid, uncitedSentences, unsupportedSentences, isAbstention: abstained, valid };
}

/** Removes markers that point to unknown sources, e.g. before display. */
export function stripInvalidCitations(answer: string, validOrdinals: number[]): string {
  const ok = new Set(validOrdinals);
  return answer.replace(MARKER_GROUP, (_whole, group: string) => {
    const kept = group
      .split(",")
      .map((n) => Number(n.trim()))
      .filter((n) => ok.has(n));
    return kept.map((n) => `[${n}]`).join("");
  });
}
