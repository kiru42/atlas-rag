/**
 * Token counting.
 *
 * We count with `cl100k_base`, the tokenizer of the text-embedding-3 family,
 * because the hard limit that matters during ingestion is the embedding
 * model's input limit. Generation models (o200k_base) tokenize differently;
 * prompt budgets therefore keep a safety margin (see retrieval/token-budget.ts).
 */
import { decode, encode } from "gpt-tokenizer/encoding/cl100k_base";

export function countTokens(text: string): number {
  if (text.length === 0) return 0;
  return encode(text).length;
}

export function encodeTokens(text: string): number[] {
  return encode(text);
}

export function decodeTokens(tokens: number[]): string {
  return decode(tokens);
}
