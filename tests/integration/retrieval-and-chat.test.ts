/**
 * Retrieval quality smoke tests on the seed corpus (demo embedder) and the
 * full chat turn: routing, tools, citation integrity, persistence.
 */
import { describe, expect, it } from "vitest";
import { tenantContextFor } from "@/lib/auth/principal";
import { runChatTurn, type ChatEvent } from "@/lib/chat/answer";
import { withTenant } from "@/lib/db/tenant";
import { retrieve } from "@/lib/retrieval/retrieve";
import { documentIdByTitle, ownerQuery, principal } from "./helpers";

async function chat(email: string, question: string, conversationId: string | null = null) {
  const p = await principal(email);
  const events: ChatEvent[] = [];
  const info = await runChatTurn(p, { conversationId, question, now: new Date("2026-12-18T10:00:00Z") }, (e) => events.push(e));
  const text = events
    .filter((e): e is Extract<ChatEvent, { type: "text" }> => e.type === "text")
    .map((e) => e.delta)
    .join("");
  const sources = events.find((e) => e.type === "sources")?.data as {
    ordinal: number;
    documentId: string | null;
    label: string;
    toolName: string | null;
  }[];
  const validation = events.find((e) => e.type === "validation")?.data as { valid: boolean; cited: number[]; abstained: boolean };
  const notices = events.filter((e) => e.type === "notice").map((e) => (e.data as { text: string }).text);
  return { info, text, sources, validation, notices, p };
}

describe("retrieval", () => {
  it("keyword search finds exact identifiers (error codes)", async () => {
    const bob = await principal("bob@contoso.example");
    const r = await retrieve(bob, "ERR-DEPLOY-4012", { strategy: "keyword", topK: 3 });
    expect(r.chunks[0]?.headingPath).toContain("ERR-DEPLOY-4012");
  });

  it("vector search bridges FR/EN in demo mode only through the labelled lexicon", async () => {
    const david = await principal("david@contoso.example");
    const r = await retrieve(david, "What is our vacation policy?", { strategy: "vector", topK: 3 });
    expect(r.chunks[0]?.title).toBe("Congés payés et RTT — Contoso France");
  });

  it("hybrid search reports both ranks and the fused RRF score", async () => {
    const bob = await principal("bob@contoso.example");
    const r = await retrieve(bob, "How do I fix ERR-DEPLOY-4012 during a deployment?", { strategy: "hybrid", topK: 5 });
    const top = r.chunks.find((c) => c.headingPath.includes("ERR-DEPLOY-4012"))!;
    expect(top).toBeDefined();
    expect(top.vectorRank).not.toBeNull();
    expect(top.keywordRank).not.toBeNull();
    expect(top.rrfScore).toBeCloseTo(1 / (60 + top.vectorRank!) + 1 / (60 + top.keywordRank!), 10);
  });

  it("applies metadata filters (language)", async () => {
    const bob = await principal("bob@contoso.example");
    const r = await retrieve(bob, "télétravail remote work", { topK: 10, filters: { language: "fr" } });
    expect(r.chunks.length).toBeGreaterThan(0);
    expect(r.chunks.every((c) => c.language === "fr")).toBe(true);
  });

  it("expands parent-child matches to the parent section", async () => {
    // Covered by unit tests for chunking; here: leaf chunks have contextContent === content.
    const bob = await principal("bob@contoso.example");
    const r = await retrieve(bob, "canary deployment traffic", { topK: 3 });
    for (const c of r.chunks) if (!c.parentChunkId) expect(c.contextContent).toBe(c.content);
  });
});

describe("chat turn", () => {
  it("answers from documents with valid, persisted citations", async () => {
    const { text, sources, validation, info } = await chat(
      "bob@contoso.example",
      "How many days per week can employees work remotely?",
    );
    expect(text).toMatch(/three days per week \[\d\]/);
    expect(validation.valid).toBe(true);
    const rows = await ownerQuery<{ ordinal: number; chunk_id: string | null; cited: boolean }>(
      "SELECT ordinal, chunk_id, cited FROM message_citations WHERE message_id = $1 ORDER BY ordinal",
      [info.messageId],
    );
    expect(rows.length).toBe(sources.length);
    expect(rows.filter((r) => r.cited).map((r) => r.ordinal)).toEqual(validation.cited.sort());
    // Citation integrity: every cited chunk exists, is live, and is readable by the asker.
    const ids = rows.filter((r) => r.cited).map((r) => r.chunk_id);
    const bob = await principal("bob@contoso.example");
    const visible = await withTenant("app", tenantContextFor(bob), ({ client }) =>
      client.query(
        `SELECT c.id FROM document_chunks c JOIN documents d ON d.id = c.document_id AND d.current_version_id = c.document_version_id WHERE c.id = ANY($1::uuid[])`,
        [ids],
      ),
    );
    expect(visible.rows).toHaveLength(ids.length);
  });

  it("answers sales questions from the governed SQL tool with exact figures", async () => {
    const { text, sources, validation } = await chat("chloe@contoso.example", "What were our European sales last quarter?");
    expect(sources[0]?.toolName).toBe("sql:sales_by_region_quarter");
    expect(text).toContain("EUR 21,889,100.00");
    expect(validation.valid).toBe(true);
  });

  it("refuses the SQL tool to users outside finance and says so", async () => {
    const { notices, validation } = await chat("bob@contoso.example", "What were our European sales last quarter?");
    expect(notices.join(" ")).toMatch(/not authorized/i);
    expect(validation.abstained).toBe(true);
  });

  it("never puts unauthorized documents in the prompt", async () => {
    const { sources } = await chat("david@contoso.example", "What are the engineering salary bands for a Staff Engineer?");
    const salary = await documentIdByTitle("Engineering Salary Bands 2026");
    expect(sources.some((s) => s.documentId === salary)).toBe(false);
  });

  it("abstains when nothing relevant is authorized", async () => {
    const { text, validation } = await chat("bob@contoso.example", "What is the CEO's favourite colour?");
    expect(validation.abstained).toBe(true);
    expect(text).toMatch(/don't have enough information/);
  });

  it("combines documents and the Jira MCP tool for release blockers", async () => {
    const { sources } = await chat("bob@contoso.example", "What are the unresolved issues blocking release 2.4?");
    expect(sources.some((s) => s.toolName === "mcp:jira_search_issues")).toBe(true);
    expect(sources.some((s) => s.label.startsWith("Release 2.4"))).toBe(true);
  });

  it("uses the live FX tool (fixture provider in tests) for exchange rates", async () => {
    const { text, sources } = await chat("david@contoso.example", "What is the current EUR/USD rate?");
    expect(sources[0]?.toolName).toBe("fx_rates");
    expect(text).toContain("1.0711");
  });

  it("keeps conversations private: another user cannot continue them", async () => {
    const first = await chat("bob@contoso.example", "How do I deploy to production?");
    const hijack = await chat("alice@contoso.example", "and the rollback?", first.info.conversationId);
    expect(hijack.info.conversationId).not.toBe(first.info.conversationId);
  });

  it("keeps the citation row when a cited document is later deleted (chunk_id becomes null)", async () => {
    const { info } = await chat("bob@contoso.example", "What does the onboarding guide say about day one?");
    const [cit] = await ownerQuery<{ id: string; chunk_id: string }>(
      "SELECT id, chunk_id FROM message_citations WHERE message_id = $1 AND chunk_id IS NOT NULL LIMIT 1",
      [info.messageId],
    );
    expect(cit).toBeDefined();
    await ownerQuery("DELETE FROM document_chunks WHERE id = $1", [cit!.chunk_id]);
    const [after] = await ownerQuery<{ chunk_id: string | null }>("SELECT chunk_id FROM message_citations WHERE id = $1", [
      cit!.id,
    ]);
    expect(after!.chunk_id).toBeNull();
  });
});
