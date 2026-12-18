/**
 * Next.js instrumentation hook: runs once per server process before any
 * request is handled. Telemetry is Node-only (no Edge runtime in Atlas).
 */
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { startTelemetry } = await import("@/lib/telemetry/otel");
    await startTelemetry("atlas-web");
  }
}
