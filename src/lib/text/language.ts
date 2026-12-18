/**
 * Heuristic FR/EN language detection (stopword frequency + diacritics).
 * Two languages are enough for the Atlas fixtures; a production system with
 * more languages would use a dedicated detector or the Azure AI Language API.
 */
const FR = new Set(
  "le la les des du de un une et est pour que qui dans sur au aux avec pas sont ces cette nous vous quel quelle quels quelles ont été trimestre".split(
    " ",
  ),
);
const EN = new Set(
  "the a an and is are for that who in on at with not these this we you what which were was have has quarter".split(" "),
);

export type Language = "en" | "fr";

export function detectLanguage(text: string, fallback: Language = "en"): Language {
  const words = text.toLowerCase().match(/[\p{L}']+/gu) ?? [];
  let fr = 0;
  let en = 0;
  for (const w of words) {
    if (FR.has(w)) fr += 1;
    if (EN.has(w)) en += 1;
  }
  fr += (text.match(/[éèêàçùûôîœ]/gi) ?? []).length * 0.5;
  if (fr === en) return fallback;
  return fr > en ? "fr" : "en";
}

/** PostgreSQL text search configuration for a language. */
export function ftsConfigFor(language: string | null | undefined): "english" | "french" | "simple" {
  if (language === "en") return "english";
  if (language === "fr") return "french";
  return "simple";
}
