import { redirect } from "next/navigation";
import { AuthError } from "next-auth";
import { demoAuthAllowed, signIn } from "@/auth";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { getConfig } from "@/lib/config";
import { getPrincipal } from "@/lib/auth/session";

// Seeded demo identities (scripts/seed.ts). Shown only when AUTH_MODE=demo.
const DEMO_USERS = [
  { email: "alice@contoso.example", label: "Alice — Contoso admin, engineering" },
  { email: "bob@contoso.example", label: "Bob — Contoso engineering" },
  { email: "chloe@contoso.example", label: "Chloé — Contoso finance" },
  { email: "hana@contoso.example", label: "Hana — Contoso HR" },
  { email: "david@contoso.example", label: "David — Contoso viewer, no group" },
  { email: "erin@fabrikam.example", label: "Erin — Fabrikam admin (other tenant)" },
];

async function demoSignIn(formData: FormData) {
  "use server";
  try {
    await signIn("demo", { email: String(formData.get("email")), redirectTo: "/chat" });
  } catch (error) {
    if (error instanceof AuthError) redirect("/login?error=1");
    throw error;
  }
}

async function entraSignIn() {
  "use server";
  await signIn("microsoft-entra-id", { redirectTo: "/chat" });
}

export default async function LoginPage({ searchParams }: PageProps<"/login">) {
  if (await getPrincipal()) redirect("/chat");
  const { error } = await searchParams;
  const mode = getConfig().AUTH_MODE;

  return (
    <div className="mx-auto max-w-xl space-y-4">
      {error && (
        <Alert variant="destructive">
          <AlertTitle>Sign-in failed</AlertTitle>
          <AlertDescription>The account is unknown or not a member of any organization.</AlertDescription>
        </Alert>
      )}
      {mode === "entra" ? (
        <Card>
          <CardHeader>
            <CardTitle>Sign in</CardTitle>
            <CardDescription>Use your organization account (Microsoft Entra ID).</CardDescription>
          </CardHeader>
          <CardContent>
            <form action={entraSignIn}>
              <Button type="submit">Sign in with Microsoft</Button>
            </form>
          </CardContent>
        </Card>
      ) : (
        <Card>
          <CardHeader>
            <CardTitle>Demo sign-in (local only)</CardTitle>
            <CardDescription>
              DEMO authentication: pick a seeded fictional user. There is no password. This mode is refused in production builds
              unless ALLOW_DEMO_AUTH=true (set only by the local docker compose stack).
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-2">
            {!demoAuthAllowed() && (
              <p className="text-sm text-destructive">Demo authentication is disabled in this environment.</p>
            )}
            {DEMO_USERS.map((u) => (
              <form key={u.email} action={demoSignIn}>
                <input type="hidden" name="email" value={u.email} />
                <Button type="submit" variant="outline" className="w-full justify-start" data-testid={`login-${u.email}`}>
                  {u.label}
                </Button>
              </form>
            ))}
          </CardContent>
        </Card>
      )}
    </div>
  );
}
