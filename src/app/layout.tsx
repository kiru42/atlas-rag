import type { Metadata } from "next";
import Link from "next/link";
import { signOut } from "@/auth";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { getAi } from "@/lib/ai";
import { getPrincipal } from "@/lib/auth/session";
import "./globals.css";

export const metadata: Metadata = {
  title: "Atlas — Enterprise Knowledge Assistant",
  description: "Reference implementation: RAG with Next.js, PostgreSQL, pgvector and Microsoft Foundry.",
};

async function logout() {
  "use server";
  await signOut({ redirectTo: "/login" });
}

export default async function RootLayout({ children }: LayoutProps<"/">) {
  const principal = await getPrincipal();
  const ai = getAi();
  return (
    <html lang="en" className="h-full antialiased">
      <body className="flex min-h-full flex-col bg-background font-sans text-foreground">
        {ai.mode === "demo" && (
          <div
            role="status"
            data-testid="demo-banner"
            className="bg-amber-100 px-4 py-1.5 text-center text-xs font-medium text-amber-900"
          >
            {ai.banner}
          </div>
        )}
        <header className="border-b">
          <div className="mx-auto flex h-14 max-w-7xl items-center gap-6 px-4">
            <Link href="/chat" className="font-semibold tracking-tight">
              Atlas <span className="font-normal text-muted-foreground">· Enterprise Knowledge Assistant</span>
            </Link>
            {principal && (
              <nav className="flex gap-4 text-sm">
                <Link href="/chat" className="hover:underline">
                  Chat
                </Link>
                {principal.role === "admin" && (
                  <Link href="/admin" className="hover:underline">
                    Admin
                  </Link>
                )}
              </nav>
            )}
            <div className="ml-auto flex items-center gap-3 text-sm">
              <Badge variant={ai.mode === "demo" ? "outline" : "secondary"} data-testid="ai-mode">
                {ai.mode === "demo" ? "DEMO" : "Microsoft Foundry"}
              </Badge>
              {principal && (
                <>
                  <span data-testid="current-user" className="text-muted-foreground">
                    {principal.displayName} · {principal.organizationName} · {principal.role}
                  </span>
                  <form action={logout}>
                    <Button variant="ghost" size="sm" type="submit">
                      Sign out
                    </Button>
                  </form>
                </>
              )}
            </div>
          </div>
        </header>
        <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-6">{children}</main>
      </body>
    </html>
  );
}
