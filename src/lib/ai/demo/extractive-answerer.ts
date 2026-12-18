/**
 * ⚠ DEMO FIXTURE — extractive answerer. No language model is involved.
 *
 * 1. Score each evidence item by lexical overlap with the question (word
 *    stems of title, section and text, plus demo-lexicon concepts).
 * 2. Keep the best items (tool results always qualify: they were computed for
 *    this exact question).
 * 3. Copy their most relevant sentences VERBATIM with an [n] citation.
 * 4. Abstain when nothing overlaps enough.
 * Two small safeguards keep the demo honest on the seed corpus: sentences
 * that look like injected instructions are never copied, and superseded
 * documents are skipped when a current one qualifies (unless the question
 * asks what changed). A real model gets the same signals through the prompt.
 * The text is streamed word by word so the UI behaves like a real model.
 * Quality is intentionally modest; it exists to run the full pipeline offline.
 */
import type { AnswerGenerator, AnswerStream, EvidenceItem, GenerationInput } from "@/lib/ai/types";
import { looksLikeInjectedInstruction } from "@/lib/generation/injection";
import { contentTerms } from "@/lib/text/terms";
import { conceptsIn } from "./lexicon";

export const DEMO_GENERATOR_MODEL = "demo-extractive-v1";

const ABSTAIN = {
  en: "I don't have enough information in the authorized sources to answer this question.",
  fr: "Je ne dispose pas d'informations suffisantes dans les sources autorisées pour répondre à cette question.",
};
const INTRO = { en: "From the authorized sources:", fr: "D'après les sources autorisées :" };

/** Prose sentences only: headings, table rows and code fences are skipped. */
function sentencesOf(text: string): string[] {
  return text
    .split(/\n+/)
    .filter((l) => !/^\s*(#|\||```|---)/.test(l))
    .map((l) =>
      l
        .replace(/^\s*(?:[-*+]|\d+\.)\s+/, "")
        .replace(/\*\*/g, "")
        .trim(),
    )
    .flatMap((l) => l.split(/(?<=[.!?])\s+(?=[A-ZÀ-Ý0-9])/u))
    .map((s) => s.trim())
    .filter((s) => s.split(/\s+/).length >= 4 && !looksLikeInjectedInstruction(s));
}

const ASKS_FOR_CHANGES =
  /\b(chang\w*|previous|former|old(?:er)?|differen\w*|compar\w*|version 1|v1|précédente?|ancienne?|évolu\w*)\b/i;
const isSuperseded = (e: EvidenceItem) => /status: superseded/i.test(e.label);

/** Stems too generic to signal relevance on their own ("policy", "company"...). */
const GENERIC = new Set(["polici", "politi", "docume", "proced", "compan", "employ", "contos", "inform", "guide", "rules"]);

function overlap(queryTerms: Set<string>, queryConcepts: Set<string>, text: string): number {
  const terms = new Set(contentTerms(text));
  const hits = [...queryTerms].filter((t) => terms.has(t)).reduce((s, t) => s + (GENERIC.has(t) ? 0.25 : 1), 0);
  const concepts = conceptsIn(text).filter((c) => queryConcepts.has(c)).length;
  return hits + concepts;
}

export function composeExtractiveAnswer(input: GenerationInput, maxItems = 2, maxSentencesPerItem = 2): string {
  const queryTerms = new Set(contentTerms(input.question));
  const queryConcepts = new Set(conceptsIn(input.question));
  const specific = [...queryTerms].filter((t) => !GENERIC.has(t)).length;
  const threshold = Math.max(1, Math.ceil(0.5 * specific));

  const scored = input.evidence.map((e: EvidenceItem) => ({
    e,
    score: overlap(queryTerms, queryConcepts, `${e.label}\n${e.headingPath ?? ""}\n${e.content}`),
  }));
  const tools = scored.filter((s) => s.e.kind === "tool");
  let qualifying = scored.filter((s) => s.e.kind === "chunk" && s.score >= threshold);
  if (!ASKS_FOR_CHANGES.test(input.question) && qualifying.some((s) => !isSuperseded(s.e))) {
    qualifying = qualifying.filter((s) => !isSuperseded(s.e));
  }
  const chunks = qualifying.sort((a, b) => b.score - a.score || a.e.ordinal - b.e.ordinal).slice(0, maxItems);

  const lines: string[] = [];
  for (const { e } of [...tools, ...chunks]) {
    const sentences = sentencesOf(e.content);
    if (sentences.length === 0) continue;
    const ranked = sentences
      .map((s, position) => ({ s, position, score: overlap(queryTerms, queryConcepts, s) }))
      .sort((a, b) => b.score - a.score || a.position - b.position);
    const limit = e.kind === "tool" ? 3 : maxSentencesPerItem;
    const picked = (ranked[0]!.score > 0 ? ranked.filter((r) => r.score > 0) : ranked)
      .slice(0, limit)
      .sort((a, b) => a.position - b.position);
    for (const { s } of picked) lines.push(`- ${s.replace(/[.:;]?$/, "")} [${e.ordinal}].`);
  }
  if (lines.length === 0) return ABSTAIN[input.language];
  return `${INTRO[input.language]}\n\n${lines.join("\n")}`;
}

export class DemoExtractiveGenerator implements AnswerGenerator {
  readonly mode = "demo" as const;
  readonly model = DEMO_GENERATOR_MODEL;

  constructor(private readonly delayMs = 12) {}

  generate(input: GenerationInput, signal?: AbortSignal): AnswerStream {
    const text = composeExtractiveAnswer(input);
    const delay = this.delayMs;
    async function* stream() {
      for (const token of text.split(/(?<=\s)/)) {
        if (signal?.aborted) return;
        if (delay > 0) await new Promise((r) => setTimeout(r, delay));
        yield token;
      }
    }
    return { textStream: stream(), usage: Promise.resolve({ promptTokens: null, completionTokens: null }) };
  }
}
