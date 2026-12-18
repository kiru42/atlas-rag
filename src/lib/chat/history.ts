/**
 * Loads a conversation for the chat page (server side, owner-only via RLS)
 * and converts it to UI messages, including the citations as they were.
 */
import "server-only";
import { tenantContextFor, type Principal } from "@/lib/auth/principal";
import { withTenant } from "@/lib/db/tenant";
import type { AtlasUIMessage, SourceInfo, ValidationInfo } from "./types";

export interface ConversationSummary {
  id: string;
  title: string;
  updatedAt: string;
}

export async function listConversations(principal: Principal): Promise<ConversationSummary[]> {
  return withTenant("app", tenantContextFor(principal), async ({ client }) => {
    const r = await client.query<{ id: string; title: string; updated_at: Date }>(
      "SELECT id, title, updated_at FROM conversations WHERE user_id = $1 AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 30",
      [principal.userId],
    );
    return r.rows.map((x) => ({ id: x.id, title: x.title, updatedAt: x.updated_at.toISOString() }));
  });
}

export async function loadConversation(principal: Principal, conversationId: string): Promise<AtlasUIMessage[] | null> {
  return withTenant("app", tenantContextFor(principal), async ({ client }) => {
    const conv = await client.query("SELECT 1 FROM conversations WHERE id = $1 AND deleted_at IS NULL", [conversationId]);
    if (conv.rowCount === 0) return null;
    const msgs = await client.query<{
      id: string;
      role: "user" | "assistant";
      content: string;
      route: { validation?: ValidationInfo; routes?: { kind: string }[]; method?: string; reasons?: string[] };
      ai_mode: "demo" | "azure" | null;
      model: string | null;
      latency_ms: number | null;
    }>(
      "SELECT id, role, content, route, ai_mode, model, latency_ms FROM messages WHERE conversation_id = $1 ORDER BY created_at",
      [conversationId],
    );
    // Citations are re-read under the CURRENT permissions: a source revoked
    // since the answer was given shows as unavailable, its text is not leaked.
    const cits = await client.query<{
      message_id: string;
      ordinal: number;
      label: string;
      tool_name: string | null;
      document_id: string | null;
      chunk_id: string | null;
      content: string | null;
      heading_path: string | null;
      page_number: number | null;
      score: number | null;
    }>(
      `SELECT mc.message_id, mc.ordinal, mc.label, mc.tool_name, mc.document_id, mc.chunk_id, c.content, c.heading_path, c.page_number, mc.score
       FROM message_citations mc
       JOIN messages m ON m.id = mc.message_id
       LEFT JOIN document_chunks c ON c.id = mc.chunk_id
       WHERE m.conversation_id = $1 ORDER BY mc.ordinal`,
      [conversationId],
    );
    return msgs.rows.map((m): AtlasUIMessage => {
      if (m.role === "user") return { id: m.id, role: "user", parts: [{ type: "text", text: m.content }] };
      const sources: SourceInfo[] = cits.rows
        .filter((c) => c.message_id === m.id)
        .map((c) => ({
          ordinal: c.ordinal,
          kind: c.tool_name ? "tool" : "chunk",
          label: c.label,
          snippet: c.tool_name
            ? "(tool result — re-run the question for fresh data)"
            : c.content
              ? c.content.slice(0, 400)
              : "Source no longer available to you (deleted or access revoked).",
          documentId: c.content ? c.document_id : null,
          chunkId: c.content ? c.chunk_id : null,
          headingPath: c.heading_path,
          pageNumber: c.page_number,
          sourceUrl: null,
          toolName: c.tool_name,
          asOf: null,
          score: c.score,
        }));
      const parts: AtlasUIMessage["parts"] = [
        {
          type: "data-route",
          data: {
            kinds: (m.route.routes ?? []).map((r) => r.kind),
            method: m.route.method ?? "",
            reasons: m.route.reasons ?? [],
          },
        },
        { type: "data-sources", data: sources },
        { type: "text", text: m.content },
      ];
      if (m.route.validation) parts.push({ type: "data-validation", data: m.route.validation });
      parts.push({
        type: "data-message",
        data: {
          messageId: m.id,
          conversationId,
          aiMode: m.ai_mode ?? "demo",
          model: m.model ?? "",
          latencyMs: m.latency_ms ?? 0,
        },
      });
      return { id: m.id, role: "assistant", parts };
    });
  });
}
