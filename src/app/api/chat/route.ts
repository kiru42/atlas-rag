/**
 * POST /api/chat — streams one answer as a Vercel AI SDK UI message stream:
 * text deltas plus typed data parts (route, sources, validation, message).
 *
 * The client sends only the new question and the conversation id. History,
 * evidence and citations are rebuilt and authorized server-side; nothing the
 * client sends can widen what the model sees.
 */
import { createUIMessageStream, createUIMessageStreamResponse } from "ai";
import { z } from "zod";
import { getPrincipal } from "@/lib/auth/session";
import { runChatTurn } from "@/lib/chat/answer";
import type { AtlasUIMessage } from "@/lib/chat/types";
import { log } from "@/lib/telemetry/logger";

const bodySchema = z.object({
  conversationId: z.uuid().nullable().optional(),
  question: z.string().trim().min(1).max(2_000),
});

export async function POST(request: Request) {
  const principal = await getPrincipal();
  if (!principal) return new Response("Unauthorized", { status: 401 });
  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "invalid request" }, { status: 400 });

  const stream = createUIMessageStream<AtlasUIMessage>({
    execute: async ({ writer }) => {
      const textId = crypto.randomUUID();
      let textStarted = false;
      await runChatTurn(
        principal,
        { conversationId: parsed.data.conversationId ?? null, question: parsed.data.question },
        (event) => {
          if (event.type === "text") {
            if (!textStarted) writer.write({ type: "text-start", id: textId });
            textStarted = true;
            writer.write({ type: "text-delta", id: textId, delta: event.delta });
          } else {
            writer.write({ type: `data-${event.type}`, data: event.data } as never);
          }
        },
        request.signal,
      );
      if (textStarted) writer.write({ type: "text-end", id: textId });
    },
    onError: (error) => {
      log.error("chat.stream_failed", { error });
      return "Atlas could not complete this answer. Please retry.";
    },
  });
  return createUIMessageStreamResponse({ stream });
}
