/**
 * Lightweight, language-agnostic text helpers (English + French).
 * Used by citation validation, the demo answerer and evaluation heuristics.
 * Deliberately simple and deterministic: they are checks, not NLP.
 */

const STOPWORDS = new Set(
  (
    // English
    "a an and are as at be been but by can could did do does for from had has have how i if in into is it its may might " +
    "more most must my no not of on or our out over per shall should so such than that the their them then there these " +
    "they this those to up us was we were what when where which while who why will with would you your about any all also " +
    "each every other only own same very just both few many much some" +
    // French
    " au aux avec ce ces cet cette dans de des du elle elles en est et être eux il ils je la le les leur leurs lui ma mais " +
    "me mes moi mon ne nos notre nous on ou où par pas pour qu que qui sa se ses son sont sur ta te tes toi ton tu un une " +
    "vos votre vous y à été était sont ont avoir fait faire comme plus moins très tout tous toute toutes quel quelle quels " +
    "quelles quoi dont lors chez sans sous entre"
  ).split(/\s+/),
);

export function stripAccents(s: string): string {
  return s.normalize("NFD").replace(/\p{Diacritic}/gu, "");
}

/** Crude stem: lower-case, accent-free, first 6 characters. Good enough to
 *  match "remotely"/"remote" or "politique"/"politiques". */
export function stem(word: string): string {
  return stripAccents(word.toLowerCase()).slice(0, 6);
}

/** Content-bearing terms (stems), excluding stopwords and 1–2 letter tokens. */
export function contentTerms(text: string): string[] {
  const words = text.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu) ?? [];
  return words
    .map((w) => w.replace(/^[ldjmnst]['’]/u, "")) // l'entreprise → entreprise
    .filter((w) => w.length > 2 && !STOPWORDS.has(w) && !/^\d+$/.test(w))
    .map(stem);
}

/**
 * Numbers normalized for comparison: "1,234.50" → "1234.5", "1 234,50" → "1234.5".
 * A comma followed by exactly three digits is treated as a thousands separator.
 */
export function extractNumbers(text: string): string[] {
  const raw = text.match(/\d[\d\u00A0\u202F ,.]*\d|\d/g) ?? [];
  return raw.map((n) => {
    let s = n.replace(/[\u00A0\u202F ]/g, "");
    s = s.replace(/,(?=\d{3}(\D|$))/g, ""); // thousands separators
    s = s.replace(",", "."); // remaining comma = decimal separator
    s = s.replace(/\.(?=\d{3}\.)/g, ""); // "1.234.567" European thousands
    if (s.includes(".")) s = s.replace(/0+$/, "").replace(/\.$/, "");
    return s;
  });
}
