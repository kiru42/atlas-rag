/**
 * Ask Atlas from the terminal, as a given (seeded) user — handy to watch the
 * whole pipeline without the UI:
 *
 *   npm run ask -- --user bob@contoso.example "How do I fix ERR-DEPLOY-4012?"
 *   npm run ask -- --user chloe@contoso.example --strategy vector "EU sales last quarter"
 */
import { parseArgs } from "node:util";
import { principalsFor, type Principal } from "@/lib/auth/principal";
import { runChatTurn } from "@/lib/chat/answer";
import { closePools, getPool } from "@/lib/db/pool";
import type { RetrievalStrategy } from "@/lib/retrieval/retrieve";

export async function principalForEmail(email: string): Promise<Principal> {
  const r = await getPool("app").query<{ user_id: string; display_name: string; organization_id: string; organization_slug: string; organization_name: string; role: Principal["role"]; groups: string[] }>(
    "SELECT * FROM app_resolve_login($1, NULL)",
    [email],
  );
  const row = r.rows[0];
  if (!row) throw new Error(`unknown user ${email}`);
  return {
    userId: row.user_id,
    email,
    displayName: row.display_name,
    organizationId: row.organization_id,
    organizationSlug: row.organization_slug,
    organizationName: row.organization_name,
    role: row.role,
    groups: row.groups,
    principals: principalsFor(row.user_id, row.organization_id, row.groups),
  };
}

async function main() {
  const { values, positionals } = parseArgs({ options: { user: { type: "string", default: "bob@contoso.example" }, strategy: { type: "string", default: "hybrid" } }, allowPositionals: true });
  const principal = await principalForEmail(values.user!);
  const question = positionals.join(" ");
  await runChatTurn(principal, { conversationId: null, question, retrieval: { strategy: values.strategy as RetrievalStrategy } }, (e) => {
    if (e.type === "text") process.stdout.write(e.delta);
    else if (e.type === "sources") console.log(`\n[sources]\n${e.data.map((s) => `  [${s.ordinal}] ${s.label}${s.headingPath ? ` › ${s.headingPath}` : ""}`).join("\n")}\n`);
    else console.log(`\n[${e.type}] ${JSON.stringify(e.data)}`);
  });
}

if (process.argv[1]?.endsWith("ask.ts")) {
  main()
    .catch((e) => {
      console.error(e);
      process.exitCode = 1;
    })
    .finally(() => closePools());
}
