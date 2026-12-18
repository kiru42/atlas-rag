/**
 * One chat turn, end to end (Pipeline B):
 *
 *   authorize → route → gather evidence (RAG and/or tools, all permission-
 *   checked) → budget the context → generate (stream) → validate citations →
 *   persist message + citations + usage → audit.
 *
 * Transport-agnostic: emits events that the API route maps onto the Vercel AI
 * SDK UI message stream, and that tests can collect directly.
 */
import { getAi } from "@/lib/ai";
import type { ChatTurn, EvidenceItem } from "@/lib/ai/types";
import { tenantContextFor, type Principal } from "@/lib/auth/principal";
import { countTokens } from "@/lib/chunking/tokens";
import { getConfig } from "@/lib/config";
import { withTenant } from "@/lib/db/tenant";
import { validateCitations } from "@/lib/generation/citations";
import { SYSTEM_PROMPT } from "@/lib/generation/prompt";
import { retrieve, type RetrievalOptions } from "@/lib/retrieval/retrieve";
import { computeContextBudget, selectContext } from "@/lib/retrieval/token-budget";
import { decideRoutes, type RouteDecision } from "@/lib/router";
import { log } from "@/lib/telemetry/logger";
import { withSpan } from "@/lib/telemetry/tracing";
import { runFxTool } from "@/lib/tools/fx";
import { callAtlasMcpTool } from "@/lib/tools/mcp/client";
import { runSqlTool, ToolAuthorizationError } from "@/lib/tools/sql/execute";
import { estimateCostUsd } from "@/lib/usage";
import type { MessageInfo, RouteInfo, SourceInfo, ValidationInfo } from "./types";

export type ChatEvent =
  | { type: "route"; data: RouteInfo }
  | { type: "sources"; data: SourceInfo[] }
  | { type: "notice"; data: { text: string } }
  | { type: "text"; delta: string }
  | { type: "validation"; data: ValidationInfo }
  | { type: "message"; data: MessageInfo };

export interface ChatInput {
  conversationId: string | null;
  question: string;
  retrieval?: Partial<RetrievalOptions>;
  now?: Date;
}

const ABSTAIN = {
  en: "I don't have enough information in the authorized sources to answer this question.",
  fr: "Je ne dispose pas d'informations suffisantes dans les sources autorisées pour répondre à cette question.",
};

/** Follow-ups ("and in France?") are expanded with the previous question for retrieval. */
export function retrievalQueryFor(question: string, history: ChatTurn[]): string {
  const lastUser = [...history].reverse().find((t) => t.role === "user");
  const short = question.trim().split(/\s+/).length <= 6;
  const anaphoric =
    /^(and|what about|how about|et|qu'en est-il|et pour|and for)\b/i.test(question.trim()) ||
    /\b(it|this|that|ça|cela|celle-ci|celui-ci)\b/i.test(question);
  return lastUser && (short || anaphoric) ? `${lastUser.content} ${question}` : question;
}

function toSourceInfo(e: EvidenceItem): SourceInfo {
  return {
    ordinal: e.ordinal,
    kind: e.kind,
    label: e.label,
    snippet: e.content.length > 400 ? `${e.content.slice(0, 400)}…` : e.content,
    documentId: e.documentId ?? null,
    chunkId: e.chunkId ?? null,
    headingPath: e.headingPath ?? null,
    pageNumber: e.pageNumber ?? null,
    sourceUrl: e.sourceUrl ?? null,
    toolName: e.toolName ?? null,
    asOf: e.asOf ?? null,
    score: e.score ?? null,
  };
}

async function gatherEvidence(
  principal: Principal,
  decision: RouteDecision,
  retrievalQuery: string,
  historyTokens: number,
  input: ChatInput,
  emit: (e: ChatEvent) => void,
) {
  const evidence: EvidenceItem[] = [];
  let embeddingTokens = 0;
  let retrievalMs = 0;
  const next = () => evidence.length + 1;

  for (const route of decision.routes) {
    try {
      if (route.kind === "rag") {
        const result = await retrieve(principal, retrievalQuery, input.retrieval);
        embeddingTokens += result.embeddingTokens;
        retrievalMs += result.timings.totalMs;
        const config = getConfig();
        const budget = computeContextBudget({
          contextWindow: config.CHAT_CONTEXT_WINDOW,
          maxOutputTokens: config.CHAT_MAX_OUTPUT_TOKENS,
          systemTokens: countTokens(SYSTEM_PROMPT),
          historyTokens,
          questionTokens: countTokens(input.question),
          safetyMarginTokens: 500,
          maxContextTokens: 6_000,
        });
        const selected = selectContext(
          result.chunks.map((c) => ({
            ...c,
            id: c.chunkId,
            content: c.contextContent,
            contentHash: c.contextHash,
            tokenCount: c.contextTokenCount,
            parentId: c.parentChunkId,
            score: c.rrfScore ?? c.score,
          })),
          { maxTokens: budget, maxChunks: 6, maxPerDocument: 3, perChunkOverheadTokens: 30 },
        );
        for (const c of selected.selected) {
          const status = c.documentStatus ? `status: ${c.documentStatus}` : null;
          const date = c.effectiveDate ? `effective ${c.effectiveDate}` : null;
          evidence.push({
            ordinal: next(),
            kind: "chunk",
            label: [c.title, status, date].filter(Boolean).join(" — "),
            content: c.content,
            chunkId: c.chunkId,
            documentId: c.documentId,
            documentVersionId: c.documentVersionId,
            headingPath: c.headingPath || undefined,
            pageNumber: c.pageNumber,
            sourceUrl: c.sourceUrl,
            score: c.rrfScore ?? c.score,
          });
        }
      } else if (route.kind === "sql") {
        evidence.push(await runSqlTool(principal, route.queryId, route.params, next()));
      } else if (route.kind === "live_api") {
        evidence.push(await runFxTool(route.params, next()));
      } else if (route.kind === "mcp") {
        evidence.push(await callAtlasMcpTool(principal, route.tool, route.args, next()));
      } else if (route.kind === "write_action") {
        emit({
          type: "notice",
          data: {
            text: "Atlas is read-only: creating or changing Jira issues requires an explicit, authorized action in Jira itself.",
          },
        });
      }
    } catch (error) {
      if (error instanceof ToolAuthorizationError) {
        emit({ type: "notice", data: { text: error.message } });
      } else {
        log.error("chat.route_failed", { route: route.kind, error });
        emit({
          type: "notice",
          data: { text: `The ${route.kind} source is temporarily unavailable; the answer may be incomplete.` },
        });
      }
    }
  }
  return { evidence, embeddingTokens, retrievalMs };
}

export async function runChatTurn(
  principal: Principal,
  input: ChatInput,
  emit: (e: ChatEvent) => void,
  signal?: AbortSignal,
): Promise<MessageInfo> {
  const started = performance.now();
  const ai = getAi();
  const ctx = tenantContextFor(principal);

  return withSpan("atlas.chat", { "atlas.org.id": principal.organizationId, "atlas.ai_mode": ai.mode }, async (span) => {
    // 1. Conversation (owned by the caller — enforced by RLS) and history.
    const { conversationId, history } = await withTenant("app", ctx, async ({ client }) => {
      let id = input.conversationId;
      if (id) {
        const owned = await client.query("SELECT 1 FROM conversations WHERE id = $1 AND deleted_at IS NULL", [id]);
        if (owned.rowCount === 0) id = null; // not yours, or deleted: start a new one
      }
      if (!id) {
        const title = input.question.length > 80 ? `${input.question.slice(0, 77)}…` : input.question;
        id = (
          await client.query<{ id: string }>(
            "INSERT INTO conversations (organization_id, user_id, title) VALUES ($1, $2, $3) RETURNING id",
            [principal.organizationId, principal.userId, title],
          )
        ).rows[0]!.id;
      }
      const h = await client.query<ChatTurn>(
        "SELECT role, content FROM messages WHERE conversation_id = $1 ORDER BY created_at DESC LIMIT 6",
        [id],
      );
      await client.query("INSERT INTO messages (organization_id, conversation_id, role, content) VALUES ($1, $2, 'user', $3)", [
        principal.organizationId,
        id,
        input.question,
      ]);
      return { conversationId: id, history: h.rows.reverse() };
    });

    // 2. Route.
    const decision = await decideRoutes(input.question, input.now);
    emit({
      type: "route",
      data: { kinds: decision.routes.map((r) => r.kind), method: decision.method, reasons: decision.reasons },
    });

    // 3. Evidence — authorized before any model sees it.
    const historyTokens = history.reduce((s, t) => s + countTokens(t.content), 0);
    const retrievalQuery = retrievalQueryFor(input.question, history);
    const { evidence, embeddingTokens, retrievalMs } = await gatherEvidence(
      principal,
      decision,
      retrievalQuery,
      historyTokens,
      input,
      emit,
    );
    emit({ type: "sources", data: evidence.map(toSourceInfo) });

    // 4. Generate. No evidence → abstain without calling the model at all.
    let answer = "";
    let usage = { promptTokens: null as number | null, completionTokens: null as number | null };
    const onlyNotices = decision.routes.every((r) => r.kind === "write_action");
    if (evidence.length === 0) {
      answer = onlyNotices ? "" : ABSTAIN[decision.language];
      if (answer) emit({ type: "text", delta: answer });
    } else {
      const stream = await withSpan(
        "atlas.generate",
        { "atlas.model": ai.generator.model, "atlas.evidence.count": evidence.length },
        async (genSpan) => {
          const s = ai.generator.generate({ question: input.question, language: decision.language, history, evidence }, signal);
          for await (const delta of s.textStream) {
            answer += delta;
            emit({ type: "text", delta });
          }
          const u = await s.usage;
          genSpan.setAttributes({
            "atlas.tokens.prompt": u.promptTokens ?? -1,
            "atlas.tokens.completion": u.completionTokens ?? -1,
          });
          return u;
        },
      );
      usage = stream;
    }

    // 5. Validate citations against the evidence actually provided.
    const report = validateCitations(
      answer,
      evidence.map((e) => ({ ordinal: e.ordinal, id: e.chunkId ?? e.toolName ?? String(e.ordinal), content: e.content })),
    );
    const validation: ValidationInfo = {
      valid: report.valid,
      cited: report.cited,
      invalid: report.invalid,
      uncitedSentences: report.uncitedSentences.length,
      unsupportedSentences: report.unsupportedSentences.length,
      abstained: report.isAbstention,
    };
    emit({ type: "validation", data: validation });

    // 6. Persist (ids, scores and usage — the audit log gets no text).
    const latencyMs = Math.round(performance.now() - started);
    const cost = estimateCostUsd({ ...usage, embeddingTokens });
    const messageId = await withTenant("app", ctx, async ({ client }) => {
      const m = await client.query<{ id: string }>(
        `INSERT INTO messages (organization_id, conversation_id, role, content, route, ai_mode, model, prompt_tokens, completion_tokens,
                               embedding_tokens, latency_ms, retrieval_ms, estimated_cost_usd, abstained)
         VALUES ($1, $2, 'assistant', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING id`,
        [
          principal.organizationId,
          conversationId,
          answer,
          JSON.stringify({ ...decision, validation }),
          ai.mode,
          ai.generator.model,
          usage.promptTokens,
          usage.completionTokens,
          embeddingTokens,
          latencyMs,
          retrievalMs,
          cost,
          report.isAbstention,
        ],
      );
      const id = m.rows[0]!.id;
      if (evidence.length > 0) {
        await client.query(
          `INSERT INTO message_citations (organization_id, message_id, ordinal, chunk_id, document_id, document_version_id, tool_name, label, score, cited)
           SELECT $1, $2, x.ordinal, x.chunk_id, x.document_id, x.version_id, x.tool_name, x.label, x.score, x.cited
           FROM unnest($3::int[], $4::uuid[], $5::uuid[], $6::uuid[], $7::text[], $8::text[], $9::real[], $10::bool[])
                AS x(ordinal, chunk_id, document_id, version_id, tool_name, label, score, cited)`,
          [
            principal.organizationId,
            id,
            evidence.map((e) => e.ordinal),
            evidence.map((e) => e.chunkId ?? null),
            evidence.map((e) => e.documentId ?? null),
            evidence.map((e) => e.documentVersionId ?? null),
            evidence.map((e) => e.toolName ?? null),
            evidence.map((e) => e.label),
            evidence.map((e) => e.score ?? null),
            evidence.map((e) => report.cited.includes(e.ordinal)),
          ],
        );
      }
      await client.query("UPDATE conversations SET updated_at = now() WHERE id = $1", [conversationId]);
      await client.query(
        `INSERT INTO audit_logs (organization_id, actor_user_id, action, target_type, target_id, details) VALUES ($1, $2, 'chat.answered', 'message', $3, $4)`,
        [
          principal.organizationId,
          principal.userId,
          id,
          JSON.stringify({
            routes: decision.routes.map((r) => r.kind),
            documents: [...new Set(evidence.map((e) => e.documentId).filter(Boolean))],
            cited: report.cited,
            valid: report.valid,
          }),
        ],
      );
      return id;
    });

    const info: MessageInfo = { messageId, conversationId, aiMode: ai.mode, model: ai.generator.model, latencyMs };
    emit({ type: "message", data: info });
    span.setAttributes({
      "atlas.latency_ms": latencyMs,
      "atlas.citations.valid": report.valid,
      "atlas.abstained": report.isAbstention,
    });
    log.info("chat.answered", {
      messageId,
      routes: decision.routes.map((r) => r.kind),
      evidence: evidence.length,
      latencyMs,
      valid: report.valid,
    });
    return info;
  });
}
