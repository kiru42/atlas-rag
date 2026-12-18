import { getPool } from "@/lib/db/pool";

/** Liveness + database readiness probe for Container Apps. No tenant data. */
export async function GET() {
  try {
    await getPool("app").query("SELECT 1");
    return Response.json({ status: "ok" });
  } catch {
    return Response.json({ status: "database unavailable" }, { status: 503 });
  }
}
