/**
 * ⚠ DEMO FIXTURE — extractive answerer. No language model is involved.
 *
 * It selects the evidence sentences that best overlap the question (word
 * stems + demo lexicon concepts), copies them verbatim with their [n]
 * citation, and streams the result word by word so the UI behaves like a real
 * streaming model. If nothing overlaps enough it abstains. Output quality is
 * intentionally modest: the point is to exercise the full pipeline offline.
 */
import type { AnswerGenerator, AnswerStream, GenerationInput } from "@/lib/ai/types";
import { contentTerms } from "@/lib/text/terms";
import { conceptsIn } from "./lexicon";

export const DEMO_GENERATOR_MODEL = "demo-extractive-v1";

const ABSTAIN = {
  en: "I don't have enough information in the authorized sources to answer this question.",
  fr: "Je ne dispose pas d'informations suffisantes dans les sources autorisées pour répondre à cette question.",
};
const INTRO = { en: "From the authorized sources:", fr: "D'après les sources autorisées :" };

interface Candidate {
  sentence: string;
  ordinal: number;
  score: number;
  position: number;
}

function sentencesOf(text: string): string[] {
  return text
    .split(/\n+/)
    .map((l) => l.replace(/^\s*(?:[-*+]|\d+\.|#+)\s*/, "").replace(/\*\*/g, "").trim())
    .flatMap((l) => l.split(/(?<=[.!?])\s+/))
    .map((s) => s.trim())
    .filter((s) => s.split(/\s+/).length >= 4 && !s.startsWith("|") && !s.startsWith("```"));
}

export function composeExtractiveAnswer(input: GenerationInput, maxSentences = 3): string {
  const queryTerms = new Set(contentTerms(input.question));
  const queryConcepts = new Set(conceptsIn(input.question));
  const candidates: Candidate[] = [];

  for (const e of input.evidence) {
    sentencesOf(e.content).forEach((sentence, position) => {
      const terms = new Set(contentTerms(sentence));
      const termHits = [...queryTerms].filter((t) => terms.has(t)).length;
      const conceptHits = conceptsIn(sentence).filter((c) => queryConcepts.has(c)).length;
      // Tool results are computed facts for this exact question: always relevant.
      const toolBonus = e.kind === "tool" ? 3 : 0;
      candidates.push({ sentence, ordinal: e.ordinal, score: termHits + 1.5 * conceptHits + toolBonus, position });
    });
  }

  const threshold = Math.max(2, Math.ceil(queryTerms.size * 0.34));
  const picked = candidates
    .filter((c) => c.score >= threshold)
    .sort((a, b) => b.score - a.score || a.ordinal - b.ordinal || a.position - b.position)
    .slice(0, maxSentences);

  if (picked.length === 0) return ABSTAIN[input.language];
  const lines = picked.map((c) => `- ${c.sentence.replace(/[.:;]?$/, ".").replace(/\.$/, ` [${c.ordinal}].`)}`);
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
