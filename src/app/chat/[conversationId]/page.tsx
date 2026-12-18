import { notFound } from "next/navigation";
import { ChatView } from "../chat-view";

export default async function ConversationPage({ params }: PageProps<"/chat/[conversationId]">) {
  const { conversationId } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(conversationId)) notFound();
  return <ChatView conversationId={conversationId} />;
}
