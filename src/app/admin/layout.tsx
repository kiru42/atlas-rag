import Link from "next/link";
import { requireAdmin } from "@/lib/auth/session";

const LINKS = [
  { href: "/admin", label: "Dashboard" },
  { href: "/admin/documents", label: "Documents & upload" },
  { href: "/admin/jobs", label: "Ingestion jobs" },
  { href: "/admin/search", label: "Search playground" },
  { href: "/admin/evaluations", label: "Evaluations" },
];

export default async function AdminLayout({ children }: LayoutProps<"/admin">) {
  await requireAdmin();
  return (
    <div className="grid gap-6 md:grid-cols-[200px_1fr]">
      <nav className="space-y-1 text-sm" aria-label="Administration">
        {LINKS.map((l) => (
          <Link key={l.href} href={l.href} className="block rounded px-2 py-1 hover:bg-muted">
            {l.label}
          </Link>
        ))}
      </nav>
      <div className="min-w-0 space-y-6">{children}</div>
    </div>
  );
}
