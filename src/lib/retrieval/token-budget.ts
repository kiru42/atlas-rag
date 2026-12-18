/**
 * Token budgeting: how much retrieved evidence fits in the prompt?
 *
 * The context window is shared by the system prompt, the conversation history,
 * the question, the retrieved evidence AND the answer. We reserve everything
 * else first, then fill the remainder with evidence in ranking order. A lower
 * `maxContextTokens` ceiling is usually wiser than "as much as fits": more
 * context costs more, is slower, and does not reliably improve answers.
 */
export interface BudgetInput {
  contextWindow: number;
  maxOutputTokens: number;
  systemTokens: number;
  historyTokens: number;
  questionTokens: number;
  /** Tokenizer mismatch + message framing. */
  safetyMarginTokens: number;
  /** Product decision: cost/latency ceiling for evidence. */
  maxContextTokens: number;
}

export function computeContextBudget(b: BudgetInput): number {
  const available =
    b.contextWindow - b.maxOutputTokens - b.systemTokens - b.historyTokens - b.questionTokens - b.safetyMarginTokens;
  return Math.max(0, Math.min(available, b.maxContextTokens));
}

export interface ContextCandidate {
  id: string;
  documentId: string;
  /** Parent chunk id for parent-child chunking; children of one parent collapse. */
  parentId: string | null;
  content: string;
  contentHash: string;
  tokenCount: number;
  score: number;
}

export type DropReason = "duplicate" | "over_budget" | "per_document_limit" | "max_chunks";

export interface SelectionOptions {
  maxTokens: number;
  maxChunks: number;
  maxPerDocument: number;
  /** Tokens spent on the "[n] Title — section" header around each chunk. */
  perChunkOverheadTokens: number;
}

export interface SelectionResult<T extends ContextCandidate> {
  selected: T[];
  dropped: { id: string; reason: DropReason }[];
  usedTokens: number;
}

export function selectContext<T extends ContextCandidate>(candidates: T[], o: SelectionOptions): SelectionResult<T> {
  const selected: T[] = [];
  const dropped: { id: string; reason: DropReason }[] = [];
  const seenHashes = new Set<string>();
  const seenParents = new Set<string>();
  const perDocument = new Map<string, number>();
  let usedTokens = 0;

  for (const c of candidates) {
    if (seenHashes.has(c.contentHash) || (c.parentId !== null && seenParents.has(c.parentId))) {
      dropped.push({ id: c.id, reason: "duplicate" });
      continue;
    }
    if (selected.length >= o.maxChunks) {
      dropped.push({ id: c.id, reason: "max_chunks" });
      continue;
    }
    if ((perDocument.get(c.documentId) ?? 0) >= o.maxPerDocument) {
      dropped.push({ id: c.id, reason: "per_document_limit" });
      continue;
    }
    const cost = c.tokenCount + o.perChunkOverheadTokens;
    if (usedTokens + cost > o.maxTokens) {
      // Keep scanning: a smaller, lower-ranked chunk may still fit.
      dropped.push({ id: c.id, reason: "over_budget" });
      continue;
    }
    selected.push(c);
    usedTokens += cost;
    seenHashes.add(c.contentHash);
    if (c.parentId !== null) seenParents.add(c.parentId);
    perDocument.set(c.documentId, (perDocument.get(c.documentId) ?? 0) + 1);
  }
  return { selected, dropped, usedTokens };
}
