/**
 * Structured JSON logger with content redaction.
 *
 * Logs carry identifiers, counts and durations — never document text,
 * prompts, questions or answers (unless LOG_CONTENT=true for local debugging).
 * Every line includes the active trace id so logs and traces correlate in
 * Application Insights.
 */
import { trace } from "@opentelemetry/api";

type Level = "debug" | "info" | "warn" | "error";
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/**
 * Keys whose values are user or document content. Only content values
 * (strings, arrays, objects) are redacted: numbers and booleans under these
 * keys are counters or flags (`evidence: 4`) and carry no content.
 */
export const CONTENT_KEYS = new Set([
  "content",
  "text",
  "prompt",
  "question",
  "answer",
  "query",
  "chunk",
  "messages",
  "evidence",
  "body",
]);

export function redact(fields: Record<string, unknown>, logContent: boolean): Record<string, unknown> {
  if (logContent) return fields;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (CONTENT_KEYS.has(k) && typeof v !== "number" && typeof v !== "boolean") {
      out[k] = typeof v === "string" ? `[redacted ${v.length} chars]` : "[redacted]";
    } else if (v && typeof v === "object" && !Array.isArray(v) && !(v instanceof Error)) {
      out[k] = redact(v as Record<string, unknown>, logContent);
    } else if (v instanceof Error) {
      out[k] = { name: v.name, message: v.message };
    } else {
      out[k] = v;
    }
  }
  return out;
}

const minLevel = (): Level => (process.env.LOG_LEVEL as Level | undefined) ?? "info";
const logContent = () => process.env.LOG_CONTENT === "true";

function write(level: Level, event: string, fields: Record<string, unknown> = {}): void {
  if (ORDER[level] < ORDER[minLevel()]) return;
  const span = trace.getActiveSpan()?.spanContext();
  const line = {
    ts: new Date().toISOString(),
    level,
    event,
    service: process.env.OTEL_SERVICE_NAME ?? "atlas",
    aiMode: process.env.AI_MODE ?? "demo",
    traceId: span?.traceId,
    spanId: span?.spanId,
    ...redact(fields, logContent()),
  };
  (level === "error" ? console.error : console.log)(JSON.stringify(line));
}

export const log = {
  debug: (event: string, fields?: Record<string, unknown>) => write("debug", event, fields),
  info: (event: string, fields?: Record<string, unknown>) => write("info", event, fields),
  warn: (event: string, fields?: Record<string, unknown>) => write("warn", event, fields),
  error: (event: string, fields?: Record<string, unknown>) => write("error", event, fields),
};
