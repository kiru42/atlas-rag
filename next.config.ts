import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Self-contained server bundle for the web container (docker/web.Dockerfile).
  output: "standalone",
  // Cache Components is deliberately OFF. Every Atlas page depends on the
  // caller's identity and document permissions; opting into shared caching
  // would require permission-aware cache keys everywhere (see docs/adr/0008).
  cacheComponents: false,
  // Native/CJS-heavy server dependencies are loaded from node_modules at
  // runtime instead of being bundled.
  serverExternalPackages: ["pg", "pgvector", "unpdf", "mammoth", "@azure/monitor-opentelemetry", "@opentelemetry/sdk-node"],
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
