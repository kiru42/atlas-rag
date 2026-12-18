/**
 * ⚠ DEMO FIXTURE — deterministic hashed n-gram "embedder" (feature hashing).
 *
 * This is NOT a neural embedding model and must not be mistaken for one. It
 * maps text to a 384-dimensional vector by hashing word stems, character
 * trigrams and demo-lexicon concepts into buckets (the "hashing trick"), then
 * L2-normalizes. Similar wording → similar vectors, so the whole pipeline
 * (pgvector storage, HNSW search, RRF, citations) runs offline and
 * reproducibly. Semantic quality is far below a real model: use AI_MODE=azure
 * for meaningful retrieval-quality measurements.
 */
import type { EmbeddingProvider, EmbeddingResult } from "@/lib/ai/types";
import { contentTerms } from "@/lib/text/terms";
import { conceptsIn } from "./lexicon";

export const DEMO_EMBEDDING_MODEL_KEY = "demo/hash-ngram-v1/384";
const DIMENSIONS = 384;

/** FNV-1a 32-bit hash. */
function fnv1a(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function addFeature(vector: Float64Array, feature: string, weight: number): void {
  const h = fnv1a(feature);
  const index = h % DIMENSIONS;
  // A second hash decides the sign, so collisions cancel out on average.
  const sign = fnv1a(`sign:${feature}`) & 1 ? 1 : -1;
  vector[index]! += sign * weight;
}

export function hashEmbed(text: string): number[] {
  const v = new Float64Array(DIMENSIONS);
  const terms = contentTerms(text);
  for (const term of terms) {
    addFeature(v, `w:${term}`, 1);
    const padded = `^${term}$`;
    for (let i = 0; i + 3 <= padded.length; i++) addFeature(v, `c:${padded.slice(i, i + 3)}`, 0.25);
  }
  for (const concept of conceptsIn(text)) addFeature(v, `concept:${concept}`, 2.5);
  addFeature(v, "bias", 0.01); // never a zero vector (cosine would be undefined)
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return Array.from(v, (x) => Number((x / norm).toFixed(6)));
}

export class DemoHashEmbedder implements EmbeddingProvider {
  readonly modelKey = DEMO_EMBEDDING_MODEL_KEY;
  readonly dimensions = DIMENSIONS;
  readonly label = "DEMO hashed n-gram fixture (not a neural model)";
  readonly maxBatchSize = 256;

  async embed(texts: string[]): Promise<EmbeddingResult> {
    return { vectors: texts.map(hashEmbed), tokens: 0 };
  }
}
