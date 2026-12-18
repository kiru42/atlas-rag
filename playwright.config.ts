import { defineConfig, devices } from "@playwright/test";
import { e2eEnv, e2ePort } from "./tests/e2e/env.mts";

/**
 * End-to-end tests in DEMO mode against the production build (`next start`)
 * and the real worker, on a dedicated database prepared by
 * tests/e2e/prepare-db.ts. Run with `npm run test:e2e` (after `npm run build`).
 */
export default defineConfig({
  testDir: "tests/e2e",
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL: `http://127.0.0.1:${e2ePort}`,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: [
    {
      command: `npx next start --hostname 127.0.0.1 --port ${e2ePort}`,
      url: `http://127.0.0.1:${e2ePort}/api/health`,
      env: e2eEnv,
      reuseExistingServer: false,
      timeout: 120_000,
    },
    {
      command: "node dist/worker.mjs",
      url: `http://127.0.0.1:${e2ePort + 1}/healthz`,
      env: e2eEnv,
      reuseExistingServer: false,
      timeout: 60_000,
    },
  ],
});
