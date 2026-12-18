import path from "node:path";
import { defineConfig } from "vitest/config";
import { integrationEnv } from "./tests/integration/env.mts";

const alias = {
  "@": path.resolve(import.meta.dirname, "src"),
  // `import "server-only"` guards modules against client bundles; Next.js
  // resolves it itself. Outside Next (tests) it is the package's no-op entry.
  "server-only": path.resolve(import.meta.dirname, "node_modules/next/dist/compiled/server-only/empty.js"),
};

// Integration tests run against a real PostgreSQL + pgvector (docker compose
// locally, a service container in CI) in a dedicated `atlas_test` database.

export default defineConfig({
  resolve: { alias },
  test: {
    projects: [
      {
        resolve: { alias },
        test: {
          name: "unit",
          include: ["tests/unit/**/*.test.ts"],
          environment: "node",
          env: { NODE_ENV: "test", LOG_LEVEL: "error" },
        },
      },
      {
        resolve: { alias },
        test: {
          name: "integration",
          include: ["tests/integration/**/*.test.ts"],
          environment: "node",
          env: integrationEnv,
          // One database shared by all files: run them sequentially.
          fileParallelism: false,
          globalSetup: ["tests/integration/global-setup.ts"],
          testTimeout: 60_000,
          hookTimeout: 180_000,
        },
      },
    ],
  },
});
