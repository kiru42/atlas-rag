/**
 * Bundles the worker and the operational CLIs (migrate, seed, embedding
 * migration, evaluation) into dist/ for the worker container image.
 * npm packages stay external (installed with `npm ci --omit=dev`), our own
 * code — including the `@/` path alias — is bundled.
 */
import { build } from "esbuild";

const entryPoints = {
  worker: "src/worker/index.ts",
  migrate: "scripts/migrate.ts",
  seed: "scripts/seed.ts",
  "embedding-migration": "scripts/embedding-migration.ts",
  "eval-retrieval": "scripts/eval-retrieval.ts",
  "eval-answers": "scripts/eval-answers.ts",
  "mcp-server": "src/lib/tools/mcp/stdio-server.ts",
};

await build({
  entryPoints,
  outdir: "dist",
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  outExtension: { ".js": ".mjs" },
  packages: "external",
  tsconfig: "tsconfig.json",
  sourcemap: true,
  logLevel: "info",
  // ESM output: provide require/__dirname for the few CJS-style call sites.
  banner: {
    js: [
      "import { createRequire as __atlasCreateRequire } from 'node:module';",
      "import { fileURLToPath as __atlasFileURLToPath } from 'node:url';",
      "import { dirname as __atlasDirname } from 'node:path';",
      "const require = __atlasCreateRequire(import.meta.url);",
      "const __filename = __atlasFileURLToPath(import.meta.url);",
      "const __dirname = __atlasDirname(__filename);",
    ].join("\n"),
  },
});
