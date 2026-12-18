/**
 * Ask Atlas from the terminal, as a given (seeded) user — handy to watch the
 * whole pipeline without the UI:
 *
 *   npm run ask -- --user bob@contoso.example "How do I fix ERR-DEPLOY-4012?"
 *   npm run ask -- --user chloe@contoso.example --strategy vector "EU sales last quarter"
 */
import { parseArgs } from "node:util";
import { principalForEmail } from "@/lib/auth/lookup";
import { runChatTurn } from "@/lib/chat/answer";
import { closePools } from "@/lib/db/pool";
import type { RetrievalStrategy } from "@/lib/retrieval/retrieve";

async function main() {
  const { values, positionals } = parseArgs({
    options: { user: { type: "string", default: "bob@contoso.example" }, strategy: { type: "string", default: "hybrid" } },
    allowPositionals: true,
  });
  const principal = await principalForEmail(values.user!);
  const question = positionals.join(" ");
  await runChatTurn(
    principal,
    { conversationId: null, question, retrieval: { strategy: values.strategy as RetrievalStrategy } },
    (e) => {
      if (e.type === "text") process.stdout.write(e.delta);
      else if (e.type === "sources")
        console.log(
          `\n[sources]\n${e.data.map((s) => `  [${s.ordinal}] ${s.label}${s.headingPath ? ` › ${s.headingPath}` : ""}`).join("\n")}\n`,
        );
      else console.log(`\n[${e.type}] ${JSON.stringify(e.data)}`);
    },
  );
}

if (process.argv[1]?.endsWith("ask.ts")) {
  main()
    .catch((e) => {
      console.error(e);
      process.exitCode = 1;
    })
    .finally(() => closePools());
}
