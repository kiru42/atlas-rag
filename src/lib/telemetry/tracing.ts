/**
 * Tracing helpers on top of the OpenTelemetry API.
 *
 * Span names follow the request path so one trace shows the whole story:
 *   atlas.chat → atlas.route → atlas.retrieve (atlas.embed_query,
 *   atlas.vector_search, atlas.keyword_search) → atlas.generate
 * and, asynchronously, atlas.enqueue → (worker) atlas.job → atlas.ingest.*
 *
 * Attributes are ids, counts, model names, token usage and timings. No text.
 */
import { context, propagation, SpanStatusCode, trace, type Attributes, type Context, type Span } from "@opentelemetry/api";

export const tracer = trace.getTracer("atlas", "1.0.0");

export async function withSpan<T>(
  name: string,
  attributes: Attributes,
  fn: (span: Span) => Promise<T>,
  parent?: Context,
): Promise<T> {
  return tracer.startActiveSpan(name, { attributes }, parent ?? context.active(), async (span) => {
    try {
      const result = await fn(span);
      span.setStatus({ code: SpanStatusCode.OK });
      return result;
    } catch (error) {
      span.recordException(error as Error);
      span.setStatus({ code: SpanStatusCode.ERROR, message: (error as Error).message });
      throw error;
    } finally {
      span.end();
    }
  });
}

/** W3C trace context of the active span, stored with a queued job. */
export function captureTraceContext(): Record<string, string> {
  const carrier: Record<string, string> = {};
  propagation.inject(context.active(), carrier);
  return carrier;
}

/** Restores the producer's context so the worker span joins the same trace. */
export function restoreTraceContext(carrier: Record<string, string> | null | undefined): Context {
  return propagation.extract(context.active(), carrier ?? {});
}
