/**
 * AI provider contracts. Exactly two implementations exist:
 *   - demo:  deterministic local fixtures (no network, no model), labelled DEMO;
 *   - azure: Microsoft Foundry / Azure OpenAI deployments.
 * The rest of the application only sees these interfaces.
 */
import type { Language } from "@/lib/text/language";

export type AiMode = "demo" | "azure";

export interface EmbeddingResult {
  vectors: number[][];
  /** Input tokens billed by the provider (0 in demo mode). */
  tokens: number;
}

export interface EmbeddingProvider {
  /** Matches embedding_models.key, e.g. "azure/text-embedding-3-small/1536". */
  readonly modelKey: string;
  readonly dimensions: number;
  /** Human-readable label shown in the UI and logs. */
  readonly label: string;
  /** Maximum inputs per request (batching). */
  readonly maxBatchSize: number;
  embed(texts: string[], signal?: AbortSignal): Promise<EmbeddingResult>;
}

/** One numbered piece of evidence placed in the prompt. */
export interface EvidenceItem {
  ordinal: number;
  kind: "chunk" | "tool";
  label: string;
  content: string;
  chunkId?: string;
  documentId?: string;
  documentVersionId?: string;
  headingPath?: string;
  pageNumber?: number | null;
  sourceUrl?: string | null;
  toolName?: string;
  /** Source timestamp for live/structured data. */
  asOf?: string;
  score?: number;
}

export interface ChatTurn {
  role: "user" | "assistant";
  content: string;
}

export interface GenerationInput {
  question: string;
  language: Language;
  history: ChatTurn[];
  evidence: EvidenceItem[];
}

export interface GenerationUsage {
  promptTokens: number | null;
  completionTokens: number | null;
}

export interface AnswerStream {
  textStream: AsyncIterable<string>;
  usage: Promise<GenerationUsage>;
}

export interface AnswerGenerator {
  readonly mode: AiMode;
  /** Deployment name (azure) or fixture name (demo). */
  readonly model: string;
  generate(input: GenerationInput, signal?: AbortSignal): AnswerStream;
}
