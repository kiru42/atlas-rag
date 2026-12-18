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
const DEFAULT_DIMENSIONS = 384;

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
  const index = h % vector.length;
  // A second hash decides the sign, so collisions cancel out on average.
  const sign = fnv1a(`sign:${feature}`) & 1 ? 1 : -1;
  vector[index]! += sign * weight;
}

/**
 * @param salt changes every hash → a different, incompatible vector space
 *   (used to simulate an embedding-model migration in tests and demos).
 */
export function hashEmbed(text: string, dimensions = DEFAULT_DIMENSIONS, salt = ""): number[] {
  const v = new Float64Array(dimensions);
  const add = (feature: string, weight: number) => addFeature(v, `${salt}${feature}`, weight);
  const terms = contentTerms(text);
  for (const term of terms) {
    add(`w:${term}`, 1);
    const padded = `^${term}$`;
    for (let i = 0; i + 3 <= padded.length; i++) add(`c:${padded.slice(i, i + 3)}`, 0.25);
  }
  for (const concept of conceptsIn(text)) add(`concept:${concept}`, 3);
  add("bias", 0.01); // never a zero vector (cosine would be undefined)
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return Array.from(v, (x) => Number((x / norm).toFixed(6)));
}

export class DemoHashEmbedder implements EmbeddingProvider {
  readonly modelKey: string;
  readonly label: string;
  readonly maxBatchSize = 256;
  private readonly salt: string;

  /** Keys look like demo/hash-ngram-v<version>/<dimensions>. */
  constructor(
    readonly version = 1,
    readonly dimensions = DEFAULT_DIMENSIONS,
  ) {
    this.modelKey = `demo/hash-ngram-v${version}/${dimensions}`;
    this.label = `DEMO hashed n-gram fixture v${version} (${dimensions} dims, not a neural model)`;
    this.salt = version === 1 ? "" : `v${version}|`;
  }

  async embed(texts: string[]): Promise<EmbeddingResult> {
    return { vectors: texts.map((t) => hashEmbed(t, this.dimensions, this.salt)), tokens: 0 };
  }
}
