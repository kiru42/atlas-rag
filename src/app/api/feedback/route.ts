import { z } from "zod";
import { getPrincipal } from "@/lib/auth/session";
import { tenantContextFor } from "@/lib/auth/principal";
import { withTenant } from "@/lib/db/tenant";

const schema = z.object({
  messageId: z.uuid(),
  rating: z.union([z.literal(1), z.literal(-1)]),
  reason: z.enum(["incorrect", "incomplete", "bad_citation", "missing_knowledge", "other"]).nullable().optional(),
  comment: z.string().max(1_000).nullable().optional(),
});

/** POST /api/feedback — thumbs up/down on an assistant message (own messages only, via RLS). */
export async function POST(request: Request) {
  const principal = await getPrincipal();
  if (!principal) return new Response("Unauthorized", { status: 401 });
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "invalid feedback" }, { status: 400 });
  const { messageId, rating, reason, comment } = parsed.data;
  const saved = await withTenant("app", tenantContextFor(principal), async ({ client }) => {
    const own = await client.query("SELECT 1 FROM messages WHERE id = $1 AND role = 'assistant'", [messageId]);
    if (own.rowCount === 0) return false;
    await client.query(
      `INSERT INTO feedback (organization_id, message_id, user_id, rating, reason, comment) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (message_id, user_id) DO UPDATE SET rating = EXCLUDED.rating, reason = EXCLUDED.reason, comment = EXCLUDED.comment`,
      [principal.organizationId, messageId, principal.userId, rating, reason ?? null, comment ?? null],
    );
    return true;
  });
  return saved ? Response.json({ ok: true }) : Response.json({ error: "not found" }, { status: 404 });
}
