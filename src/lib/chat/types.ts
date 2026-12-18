/**
 * Types shared by the chat API route and the chat UI (client-safe: no server
 * imports). The stream is a Vercel AI SDK UI message stream with typed data
 * parts alongside the streamed text.
 */
import type { UIMessage } from "ai";

export interface SourceInfo {
  ordinal: number;
  kind: "chunk" | "tool";
  label: string;
  snippet: string;
  documentId: string | null;
  chunkId: string | null;
  headingPath: string | null;
  pageNumber: number | null;
  sourceUrl: string | null;
  toolName: string | null;
  asOf: string | null;
  score: number | null;
}

export interface RouteInfo {
  kinds: string[];
  method: string;
  reasons: string[];
}

export interface ValidationInfo {
  valid: boolean;
  cited: number[];
  invalid: number[];
  uncitedSentences: number;
  unsupportedSentences: number;
  abstained: boolean;
}

export interface MessageInfo {
  messageId: string;
  conversationId: string;
  aiMode: "demo" | "azure";
  model: string;
  latencyMs: number;
}

export type AtlasDataParts = {
  route: RouteInfo;
  sources: SourceInfo[];
  notice: { text: string };
  validation: ValidationInfo;
  message: MessageInfo;
};

export type AtlasUIMessage = UIMessage<never, AtlasDataParts>;
