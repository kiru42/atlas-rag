/**
 * Embedding providers by model key — needed when several models coexist
 * during an embedding migration (re-embedding with a "building" model while
 * queries still use the "active" one).
 */
import { getAi } from "@/lib/ai";
import { AzureEmbeddingProvider, createAzureClient } from "@/lib/ai/azure/provider";
import { DemoHashEmbedder } from "@/lib/ai/demo/hash-embedder";
import type { EmbeddingProvider } from "@/lib/ai/types";
import { getConfig } from "@/lib/config";
import { PermanentError } from "@/lib/queue/retry";

export function embedderForModel(modelKey: string): EmbeddingProvider {
  const active = getAi().embedder;
  if (active.modelKey === modelKey) return active;
  const demo = /^demo\/hash-ngram-v(\d+)\/(\d+)$/.exec(modelKey);
  if (demo) return new DemoHashEmbedder(Number(demo[1]), Number(demo[2]));
  const m = /^azure\/(.+)\/(\d+)$/.exec(modelKey);
  if (m) {
    const config = getConfig();
    if (config.AI_MODE !== "azure") throw new PermanentError(`model ${modelKey} requires AI_MODE=azure`);
    return new AzureEmbeddingProvider(createAzureClient(config), m[1]!, Number(m[2]));
  }
  throw new PermanentError(`unknown embedding model key ${modelKey}`);
}

/** Embeds texts in provider-sized batches. */
export async function embedInBatches(
  provider: EmbeddingProvider,
  texts: string[],
  signal?: AbortSignal,
): Promise<{ vectors: number[][]; tokens: number }> {
  const vectors: number[][] = [];
  let tokens = 0;
  for (let i = 0; i < texts.length; i += provider.maxBatchSize) {
    const r = await provider.embed(texts.slice(i, i + provider.maxBatchSize), signal);
    vectors.push(...r.vectors);
    tokens += r.tokens;
  }
  return { vectors, tokens };
}
