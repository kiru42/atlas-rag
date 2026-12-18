/**
 * Provider selection. AI_MODE is read once; there is no runtime fallback from
 * azure to demo (a misconfigured azure deployment must fail loudly, not
 * quietly serve fixture answers).
 */
import { getConfig } from "@/lib/config";
import { AzureAnswerGenerator, AzureEmbeddingProvider, createAzureClient } from "./azure/provider";
import { DemoExtractiveGenerator } from "./demo/extractive-answerer";
import { DemoHashEmbedder } from "./demo/hash-embedder";
import type { AiMode, AnswerGenerator, EmbeddingProvider } from "./types";

export interface AiProviders {
  mode: AiMode;
  embedder: EmbeddingProvider;
  generator: AnswerGenerator;
  /** Shown in the UI header and written to logs. */
  banner: string;
}

let cached: AiProviders | undefined;

export function getAi(): AiProviders {
  if (cached) return cached;
  const config = getConfig();
  if (config.AI_MODE === "demo") {
    cached = {
      mode: "demo",
      embedder: new DemoHashEmbedder(),
      generator: new DemoExtractiveGenerator(config.NODE_ENV === "test" ? 0 : 12),
      banner: "DEMO MODE — local fixture embedder + extractive answers. No AI model is called.",
    };
  } else {
    const client = createAzureClient(config);
    cached = {
      mode: "azure",
      embedder: new AzureEmbeddingProvider(
        client,
        config.AZURE_OPENAI_EMBEDDING_DEPLOYMENT!,
        config.AZURE_OPENAI_EMBEDDING_DIMENSIONS,
      ),
      generator: new AzureAnswerGenerator(
        client,
        config.AZURE_OPENAI_CHAT_DEPLOYMENT!,
        config.CHAT_MAX_OUTPUT_TOKENS,
        config.AZURE_OPENAI_CHAT_MODEL,
      ),
      banner: `Microsoft Foundry — chat: ${config.AZURE_OPENAI_CHAT_DEPLOYMENT}, embeddings: ${config.AZURE_OPENAI_EMBEDDING_DEPLOYMENT}`,
    };
  }
  return cached;
}

export function setAiForTests(providers: AiProviders | undefined): void {
  cached = providers;
}
