import Link from "next/link";
import { notFound } from "next/navigation";
import { ChatPanel } from "@/components/chat/chat-panel";
import { getAi } from "@/lib/ai";
import { requirePrincipal } from "@/lib/auth/session";
import { listConversations, loadConversation } from "@/lib/chat/history";

const SUGGESTIONS = [
  "What is our remote work policy?",
  "How do I deploy an application to production?",
  "What are the unresolved issues blocking release 2.4?",
  "What were our European sales last quarter?",
  "Summarize the latest architecture decisions",
  "What changed between the previous and current security policies?",
  "Quelle est la politique de congés ?",
  "What is the current EUR/USD rate?",
];

export async function ChatView({ conversationId }: { conversationId: string | null }) {
  const principal = await requirePrincipal();
  const [conversations, initialMessages] = await Promise.all([
    listConversations(principal),
    conversationId ? loadConversation(principal, conversationId) : Promise.resolve([]),
  ]);
  if (conversationId && initialMessages === null) notFound();

  return (
    <div className="grid gap-6 md:grid-cols-[220px_1fr]">
      <aside className="space-y-2 text-sm">
        <Link href="/chat" className="block font-medium hover:underline">
          + New conversation
        </Link>
        <ul className="space-y-1" data-testid="conversation-list">
          {conversations.map((c) => (
            <li key={c.id}>
              <Link
                href={`/chat/${c.id}`}
                className={`block truncate rounded px-2 py-1 hover:bg-muted ${c.id === conversationId ? "bg-muted font-medium" : ""}`}
              >
                {c.title}
              </Link>
            </li>
          ))}
        </ul>
      </aside>
      <ChatPanel
        key={conversationId ?? "new"}
        conversationId={conversationId}
        initialMessages={initialMessages ?? []}
        suggestions={SUGGESTIONS}
        aiMode={getAi().mode}
      />
    </div>
  );
}
