/**
 * Authentication (Auth.js v5).
 *
 *   AUTH_MODE=entra → Microsoft Entra ID (OpenID Connect). Users must already
 *                     exist in Atlas (provisioned by SCIM/sync or an admin);
 *                     the Entra object id (`oid`) is the stable key.
 *   AUTH_MODE=demo  → ⚠ LOCAL DEMO ONLY: pick a seeded user, no password.
 *                     Refused in production unless ALLOW_DEMO_AUTH=true
 *                     (set only by the local docker-compose stack).
 *
 * The session (JWT cookie) carries only the user id and organization id.
 * Role and groups are reloaded from the database on every request
 * (src/lib/auth/session.ts), so revocations apply immediately.
 */
import NextAuth, { type NextAuthConfig } from "next-auth";
import Credentials from "next-auth/providers/credentials";
import MicrosoftEntraID from "next-auth/providers/microsoft-entra-id";
import { getConfig } from "@/lib/config";
import { getPool } from "@/lib/db/pool";

interface LoginRow {
  user_id: string;
  display_name: string;
  organization_id: string;
  organization_slug: string;
}

async function resolveLogin(email: string | null, externalId: string | null): Promise<LoginRow | null> {
  const r = await getPool("app").query<LoginRow>("SELECT * FROM app_resolve_login($1, $2)", [email ?? "", externalId]);
  return r.rows[0] ?? null;
}

export function demoAuthAllowed(): boolean {
  const c = getConfig();
  return c.AUTH_MODE === "demo" && (c.NODE_ENV !== "production" || c.ALLOW_DEMO_AUTH);
}

function providers(): NextAuthConfig["providers"] {
  const c = getConfig();
  if (c.AUTH_MODE === "entra") {
    return [
      MicrosoftEntraID({
        clientId: c.AUTH_MICROSOFT_ENTRA_ID_ID,
        clientSecret: c.AUTH_MICROSOFT_ENTRA_ID_SECRET,
        issuer: c.AUTH_MICROSOFT_ENTRA_ID_ISSUER,
      }),
    ];
  }
  return [
    Credentials({
      id: "demo",
      name: "Demo user (local only)",
      credentials: { email: { label: "Email", type: "email" } },
      async authorize(credentials) {
        if (!demoAuthAllowed()) return null;
        const email = String(credentials?.email ?? "").toLowerCase();
        const row = await resolveLogin(email, null);
        return row ? { id: row.user_id, email, name: row.display_name } : null;
      },
    }),
  ];
}

export const { handlers, auth, signIn, signOut } = NextAuth(() => ({
  providers: providers(),
  session: { strategy: "jwt", maxAge: 8 * 60 * 60 },
  trustHost: true,
  secret:
    process.env.AUTH_SECRET ?? (getConfig().NODE_ENV !== "production" ? "atlas-local-dev-secret-not-for-production" : undefined),
  pages: { signIn: "/login" },
  callbacks: {
    async signIn({ account, profile }) {
      if (account?.provider !== "microsoft-entra-id") return true;
      const oid = (profile as { oid?: string } | undefined)?.oid ?? null;
      return oid !== null && (await resolveLogin(null, oid)) !== null; // not provisioned → denied
    },
    async jwt({ token, user, account, profile }) {
      if (account?.provider === "microsoft-entra-id") {
        const row = await resolveLogin(null, (profile as { oid?: string }).oid ?? null);
        if (row) Object.assign(token, { uid: row.user_id, orgId: row.organization_id });
      } else if (user?.id) {
        const row = await resolveLogin(user.email ?? null, null);
        if (row) Object.assign(token, { uid: row.user_id, orgId: row.organization_id });
      }
      return token;
    },
    async session({ session, token }) {
      return { ...session, uid: token.uid as string | undefined, orgId: token.orgId as string | undefined };
    },
  },
}));
