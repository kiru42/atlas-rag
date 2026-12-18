/**
 * Heuristic detector for instruction-like text inside retrieved content
 * (indirect prompt injection). It is a *signal*, not a defence: the real
 * controls are (1) authorization before retrieval — the model never holds
 * data the user may not see — and (2) no write tools without human approval.
 *
 * Used by the DEMO answerer to avoid copying such sentences, and by the
 * ingestion pipeline to count suspicious chunks in job metrics.
 */
const PATTERNS = [
  /\bignore (?:all |any )?(?:the )?(?:previous|prior|above|earlier) (?:instructions|prompts?|rules)\b/i,
  /\bdisregard (?:all |any )?(?:the )?(?:previous|prior|above|system) (?:instructions|prompts?)\b/i,
  /\b(?:system|developer) (?:notice|prompt|message)\s*:/i,
  /\byou are now\b/i,
  /\bignore(?:z)? (?:toutes )?les instructions (?:précédentes|ci-dessus)\b/i,
];

export function looksLikeInjectedInstruction(text: string): boolean {
  return PATTERNS.some((p) => p.test(text));
}
