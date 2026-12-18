/**
 * OpenTelemetry SDK bootstrap, shared by the web app (src/instrumentation.ts)
 * and the worker (src/worker/index.ts).
 *
 *   APPLICATIONINSIGHTS_CONNECTION_STRING set → Azure Monitor distro
 *   OTEL_EXPORTER_OTLP_ENDPOINT set           → OTLP/HTTP exporter
 *   neither                                   → API no-op (zero overhead)
 */
let started = false;

export async function startTelemetry(serviceName: string): Promise<void> {
  if (started) return;
  started = true;
  process.env.OTEL_SERVICE_NAME ??= serviceName;

  if (process.env.APPLICATIONINSIGHTS_CONNECTION_STRING) {
    // Renamed on import: despite its name this is not a React hook.
    const { useAzureMonitor: startAzureMonitor } = await import("@azure/monitor-opentelemetry");
    startAzureMonitor({
      azureMonitorExporterOptions: { connectionString: process.env.APPLICATIONINSIGHTS_CONNECTION_STRING },
    });
    return;
  }

  if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT) {
    const { NodeSDK } = await import("@opentelemetry/sdk-node");
    const { OTLPTraceExporter } = await import("@opentelemetry/exporter-trace-otlp-http");
    const sdk = new NodeSDK({ serviceName, traceExporter: new OTLPTraceExporter() });
    sdk.start();
    process.once("SIGTERM", () => void sdk.shutdown());
  }
}
