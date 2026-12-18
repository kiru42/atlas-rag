/**
 * Cost estimation from token usage and *your* prices (USD per 1M tokens,
 * configured per deployment). No built-in price list: model prices change and
 * depend on region, deployment type and contract. Unknown price → null cost.
 */
import { getConfig } from "@/lib/config";

export function estimateCostUsd(usage: {
  promptTokens: number | null;
  completionTokens: number | null;
  embeddingTokens: number | null;
}): number | null {
  const c = getConfig();
  if (c.AI_MODE === "demo") return 0; // nothing billable is called in demo mode
  const parts: number[] = [];
  if (usage.promptTokens !== null) {
    if (c.PRICE_CHAT_INPUT_PER_1M_USD === undefined) return null;
    parts.push((usage.promptTokens / 1e6) * c.PRICE_CHAT_INPUT_PER_1M_USD);
  }
  if (usage.completionTokens !== null) {
    if (c.PRICE_CHAT_OUTPUT_PER_1M_USD === undefined) return null;
    parts.push((usage.completionTokens / 1e6) * c.PRICE_CHAT_OUTPUT_PER_1M_USD);
  }
  if (usage.embeddingTokens) {
    if (c.PRICE_EMBEDDING_PER_1M_USD === undefined) return null;
    parts.push((usage.embeddingTokens / 1e6) * c.PRICE_EMBEDDING_PER_1M_USD);
  }
  return Number(parts.reduce((a, b) => a + b, 0).toFixed(6));
}
