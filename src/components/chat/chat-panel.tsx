"use client";

/**
 * Chat UI on top of the Vercel AI SDK `useChat` hook.
 *
 * - Streams the answer text as it is generated.
 * - Renders [n] markers as clickable citation chips; the sources panel shows
 *   the exact chunk (or tool result) that was placed in the prompt.
 * - Shows the server-side citation validation and the routing decision.
 * - Labels DEMO answers explicitly (extractive, no LLM).
 */
import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport } from "ai";
import Link from "next/link";
import { useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import type { AtlasUIMessage, MessageInfo, RouteInfo, SourceInfo, ValidationInfo } from "@/lib/chat/types";

interface Props {
  conversationId: string | null;
  initialMessages: AtlasUIMessage[];
  suggestions: string[];
  aiMode: "demo" | "azure";
}

// Only the new question travels; the server rebuilds history and evidence
// itself, so nothing sent by the client can widen what the model sees.
const transport = new DefaultChatTransport<AtlasUIMessage>({
  api: "/api/chat",
  prepareSendMessagesRequest: ({ messages, body }) => ({
    body: {
      question: textOf(messages.at(-1)!),
      conversationId: (body as { conversationId?: string | null } | undefined)?.conversationId ?? null,
    },
  }),
});

function partData<T>(m: AtlasUIMessage, type: string): T | undefined {
  const p = m.parts.find((x) => x.type === type) as { data: T } | undefined;
  return p?.data;
}

function textOf(m: AtlasUIMessage): string {
  return m.parts
    .filter((p) => p.type === "text")
    .map((p) => (p as { text: string }).text)
    .join("");
}

/** Splits text on [n] markers so they can be rendered as buttons. */
function renderWithCitations(text: string, sources: SourceInfo[], invalid: number[], onSelect: (n: number) => void) {
  const pieces = text.split(/(\[\d+(?:\s*,\s*\d+)*\])/g);
  return pieces.map((piece, i) => {
    const m = /^\[(\d+(?:\s*,\s*\d+)*)\]$/.exec(piece);
    if (!m) return <span key={i}>{piece}</span>;
    return m[1]!.split(",").map((n) => {
      const ordinal = Number(n.trim());
      const known = sources.some((s) => s.ordinal === ordinal) && !invalid.includes(ordinal);
      return (
        <button
          key={`${i}-${ordinal}`}
          type="button"
          data-testid="citation-chip"
          onClick={() => onSelect(ordinal)}
          title={known ? "Show source" : "This citation does not match any provided source"}
          className={`mx-0.5 rounded px-1 align-super text-[10px] font-semibold ${known ? "bg-blue-100 text-blue-900 hover:bg-blue-200" : "bg-red-100 text-red-900 line-through"}`}
        >
          {ordinal}
        </button>
      );
    });
  });
}

function Feedback({ messageId }: { messageId: string }) {
  const [sent, setSent] = useState<1 | -1 | null>(null);
  async function send(rating: 1 | -1) {
    const reason = rating === -1 ? "incorrect" : null;
    const res = await fetch("/api/feedback", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messageId, rating, reason }),
    });
    if (res.ok) setSent(rating);
  }
  return (
    <span className="ml-auto flex items-center gap-1 text-xs text-muted-foreground">
      {sent ? (
        <span data-testid="feedback-sent">Thanks for the feedback</span>
      ) : (
        <>
          <Button size="xs" variant="ghost" aria-label="Helpful" onClick={() => send(1)}>
            👍
          </Button>
          <Button size="xs" variant="ghost" aria-label="Not helpful" onClick={() => send(-1)}>
            👎
          </Button>
        </>
      )}
    </span>
  );
}

function AssistantMessage({ message, aiMode }: { message: AtlasUIMessage; aiMode: "demo" | "azure" }) {
  const [selected, setSelected] = useState<number | null>(null);
  const sources = partData<SourceInfo[]>(message, "data-sources") ?? [];
  const validation = partData<ValidationInfo>(message, "data-validation");
  const route = partData<RouteInfo>(message, "data-route");
  const info = partData<MessageInfo>(message, "data-message");
  const notices = message.parts
    .filter((p) => p.type === "data-notice")
    .map((p) => (p as unknown as { data: { text: string } }).data.text);
  const text = textOf(message);
  const active = sources.find((s) => s.ordinal === selected);

  return (
    <div data-testid="assistant-message" className="space-y-2 rounded-lg border bg-card p-4">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        {aiMode === "demo" && <Badge variant="outline">DEMO · extractive answer, no LLM</Badge>}
        {route && route.kinds.length > 0 && (
          <Badge variant="secondary" title={route.reasons.join("\n")} data-testid="route-badge">
            route: {route.kinds.join(" + ")}
          </Badge>
        )}
        {validation && (
          <Badge variant={validation.valid ? "secondary" : "destructive"} data-testid="validation-badge">
            {validation.abstained
              ? "abstained (no sufficient evidence)"
              : validation.valid
                ? "citations verified"
                : `citation issues: ${validation.invalid.length} unknown, ${validation.unsupportedSentences} unsupported, ${validation.uncitedSentences} uncited`}
          </Badge>
        )}
        {info && <span className="text-muted-foreground">{info.latencyMs} ms</span>}
        {info && <Feedback messageId={info.messageId} />}
      </div>
      {notices.map((n, i) => (
        <p key={i} className="rounded bg-amber-50 px-2 py-1 text-sm text-amber-900" data-testid="notice">
          {n}
        </p>
      ))}
      <div className="whitespace-pre-wrap text-sm leading-relaxed" data-testid="answer-text">
        {renderWithCitations(text, sources, validation?.invalid ?? [], setSelected)}
      </div>
      {sources.length > 0 && (
        <details open={selected !== null} className="text-sm">
          <summary className="cursor-pointer text-xs text-muted-foreground">
            {sources.length} sources provided to the model
          </summary>
          <ol className="mt-2 space-y-2">
            {sources.map((s) => (
              <li
                key={s.ordinal}
                data-testid="source-item"
                className={`rounded border p-2 ${s.ordinal === active?.ordinal ? "border-blue-400 bg-blue-50" : ""} ${validation?.cited.includes(s.ordinal) ? "" : "opacity-70"}`}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold">[{s.ordinal}]</span>
                  {s.documentId ? (
                    <Link
                      className="font-medium hover:underline"
                      href={`/documents/${s.documentId}${s.chunkId ? `?chunk=${s.chunkId}` : ""}`}
                    >
                      {s.label}
                    </Link>
                  ) : (
                    <span className="font-medium">{s.label}</span>
                  )}
                  {s.kind === "tool" && <Badge variant="outline">tool</Badge>}
                  {s.headingPath && <span className="text-xs text-muted-foreground">› {s.headingPath}</span>}
                  {s.pageNumber && <span className="text-xs text-muted-foreground">p. {s.pageNumber}</span>}
                  {s.asOf && <span className="text-xs text-muted-foreground">as of {s.asOf}</span>}
                  {validation && !validation.cited.includes(s.ordinal) && (
                    <span className="text-xs text-muted-foreground">(not cited)</span>
                  )}
                </div>
                <p className="mt-1 whitespace-pre-wrap text-xs text-muted-foreground">{s.snippet}</p>
              </li>
            ))}
          </ol>
        </details>
      )}
    </div>
  );
}

export function ChatPanel({ conversationId, initialMessages, suggestions, aiMode }: Props) {
  const conversationRef = useRef<string | null>(conversationId);
  const [input, setInput] = useState("");
  const { messages, sendMessage, status, error } = useChat<AtlasUIMessage>({
    id: conversationId ?? undefined,
    messages: initialMessages,
    transport,
    onData: (part) => {
      if (part.type === "data-message") {
        const id = (part.data as MessageInfo).conversationId;
        if (conversationRef.current !== id) {
          conversationRef.current = id;
          window.history.replaceState(null, "", `/chat/${id}`);
        }
      }
    },
  });
  const busy = status === "submitted" || status === "streaming";

  function submit(question: string) {
    if (!question.trim() || busy) return;
    void sendMessage({ text: question.trim() }, { body: { conversationId: conversationRef.current } });
    setInput("");
  }

  return (
    <section className="flex min-h-[70vh] flex-col gap-4">
      <div className="flex-1 space-y-4" data-testid="messages">
        {messages.length === 0 && (
          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">
              Ask a question about Contoso&apos;s documents, data or live systems. Answers only use sources you are allowed to
              read.
            </p>
            <div className="flex flex-wrap gap-2">
              {suggestions.map((s) => (
                <Button key={s} variant="outline" size="sm" onClick={() => submit(s)}>
                  {s}
                </Button>
              ))}
            </div>
          </div>
        )}
        {messages.map((m) =>
          m.role === "user" ? (
            <div
              key={m.id}
              className="ml-auto max-w-[80%] rounded-lg bg-primary px-4 py-2 text-sm text-primary-foreground"
              data-testid="user-message"
            >
              {textOf(m)}
            </div>
          ) : (
            <AssistantMessage key={m.id} message={m} aiMode={aiMode} />
          ),
        )}
        {status === "submitted" && <p className="text-sm text-muted-foreground">Retrieving authorized sources…</p>}
        {error && <p className="text-sm text-destructive">The answer could not be completed. Please retry.</p>}
      </div>
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          submit(input);
        }}
      >
        <Textarea
          data-testid="chat-input"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              submit(input);
            }
          }}
          placeholder="Ask Atlas… (Enter to send, Shift+Enter for a new line)"
          className="min-h-12"
          aria-label="Question"
        />
        <Button type="submit" disabled={busy || !input.trim()} data-testid="chat-submit">
          Send
        </Button>
      </form>
    </section>
  );
}
