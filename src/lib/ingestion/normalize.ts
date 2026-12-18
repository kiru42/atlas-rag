/**
 * Text normalization applied to every extracted document before hashing and
 * chunking. Deterministic: the same input always yields the same content hash,
 * which is what makes re-sync idempotent.
 */

export function normalizeText(input: string): string {
  return (
    input
      .normalize("NFC")
      .replace(/\r\n?/g, "\n")
      // zero-width chars, BOM, soft hyphen
      .replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/g, "")
      // non-breaking & exotic spaces → regular space (FR typography uses U+202F)
      .replace(/[\u00A0\u2007\u202F\t]/g, " ")
      .replace(/[ ]+$/gm, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim()
  );
}

/** "infra-\nstructure" → "infrastructure" (PDF line-break hyphenation). */
export function dehyphenate(text: string): string {
  return text.replace(/(\p{Ll})-\n(\p{Ll})/gu, "$1$2");
}

/**
 * Removes running headers/footers from paginated text: a line seen in the
 * first or last two lines of at least 60% of pages (min. 3 pages) is
 * boilerplate. Digits are masked so "Page 3 of 12" matches "Page 4 of 12".
 */
export function removeRepeatedHeadersFooters(pages: string[]): string[] {
  if (pages.length < 2) return pages;
  const mask = (l: string) => l.trim().replace(/\d+/g, "#");
  const counts = new Map<string, number>();
  for (const page of pages) {
    const lines = page.split("\n").filter((l) => l.trim());
    const edge = new Set([...lines.slice(0, 2), ...lines.slice(-2)].map(mask));
    for (const key of edge) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const boilerplate = new Set([...counts].filter(([k, n]) => k.length > 0 && n / pages.length >= 0.6).map(([k]) => k));
  return pages.map((page) => {
    const lines = page.split("\n");
    const nonEmpty = lines.map((l, i) => ({ l, i })).filter(({ l }) => l.trim());
    const edgeIdx = new Set([...nonEmpty.slice(0, 2), ...nonEmpty.slice(-2)].map(({ i }) => i));
    return lines.filter((l, i) => !(edgeIdx.has(i) && boilerplate.has(mask(l)))).join("\n");
  });
}
