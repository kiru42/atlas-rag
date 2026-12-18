/**
 * Microsoft Foundry / Azure OpenAI provider (AI_MODE=azure).
 *
 * Uses the Vercel AI SDK Azure provider against the OpenAI v1-compatible
 * endpoint of a Foundry (Azure OpenAI) resource. Authentication:
 *   - in Azure: managed identity via DefaultAzureCredential, token scope
 *     https://cognitiveservices.azure.com/.default (RBAC role
 *     "Cognitive Services OpenAI User" on the resource);
 *   - locally: AZURE_OPENAI_API_KEY if set (never in production).
 * Deployment names come from configuration; model availability and quotas
 * depend on your region and subscription.
 */
import { createAzure } from "@ai-sdk/azure";
import { DefaultAzureCredential, getBearerTokenProvider } from "@azure/identity";
import { embedMany, streamText } from "ai";
import type { AppConfig } from "@/lib/config";
import { withRetry } from "@/lib/queue/retry";
import { buildUserMessage, SYSTEM_PROMPT } from "@/lib/generation/prompt";
import type { AnswerGenerator, AnswerStream, EmbeddingProvider, EmbeddingResult, GenerationInput } from "@/lib/ai/types";

const COGNITIVE_SERVICES_SCOPE = "https://cognitiveservices.azure.com/.default";

export function createAzureClient(config: AppConfig) {
  const baseURL = config.AZURE_OPENAI_BASE_URL!;
  if (config.AZURE_OPENAI_API_KEY) {
    return createAzure({ baseURL, apiKey: config.AZURE_OPENAI_API_KEY });
  }
  const tokenProvider = getBearerTokenProvider(new DefaultAzureCredential(), COGNITIVE_SERVICES_SCOPE);
  return createAzure({ baseURL, tokenProvider });
}

type AzureClient = ReturnType<typeof createAzureClient>;

export class AzureEmbeddingProvider implements EmbeddingProvider {
  readonly modelKey: string;
  readonly dimensions: number;
  readonly label: string;
  readonly maxBatchSize = 64;

  constructor(
    private readonly client: AzureClient,
    private readonly deployment: string,
    dimensions: number,
  ) {
    this.dimensions = dimensions;
    // Convention: azure/<deployment>/<dimensions>. Register new keys with
    // `npm run embeddings:migrate -- register ...` before switching.
    this.modelKey = `azure/${deployment}/${dimensions}`;
    this.label = `Azure OpenAI ${deployment} (${dimensions} dims)`;
  }

  async embed(texts: string[], signal?: AbortSignal): Promise<EmbeddingResult> {
    const result = await withRetry(
      () =>
        embedMany({
          model: this.client.embedding(this.deployment),
          values: texts,
          // text-embedding-3 models support shortened vectors via `dimensions`.
          dimensions: this.dimensions,
          maxRetries: 0, // retries are ours (backoff + jitter, Retry-After aware)
          abortSignal: signal,
        }),
      { retries: 4, baseMs: 1_000, maxMs: 30_000 },
    );
    for (const v of result.embeddings) {
      if (v.length !== this.dimensions) throw new Error(`Embedding has ${v.length} dims, expected ${this.dimensions}`);
    }
    return { vectors: result.embeddings, tokens: result.usage?.tokens ?? 0 };
  }
}

export class AzureAnswerGenerator implements AnswerGenerator {
  readonly mode = "azure" as const;

  constructor(
    private readonly client: AzureClient,
    readonly model: string,
    private readonly maxOutputTokens: number,
    private readonly modelId?: string,
  ) {}

  generate(input: GenerationInput, signal?: AbortSignal): AnswerStream {
    const result = streamText({
      model: this.client(this.model, this.modelId ? { modelId: this.modelId } : undefined),
      instructions: SYSTEM_PROMPT,
      messages: [
        ...input.history.map((t) => ({ role: t.role, content: t.content })),
        { role: "user" as const, content: buildUserMessage(input.question, input.evidence, input.language) },
      ],
      maxOutputTokens: this.maxOutputTokens,
      // Ignored (with an SDK warning) for reasoning models when modelId is known.
      temperature: 0,
      abortSignal: signal,
    });
    return {
      textStream: result.textStream,
      usage: Promise.resolve(result.usage).then((u) => ({
        promptTokens: u.inputTokens ?? null,
        completionTokens: u.outputTokens ?? null,
      })),
    };
  }
}
