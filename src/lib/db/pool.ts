/**
 * PostgreSQL connection pools, one per runtime role.
 *
 *   app    → atlas_app    (web)    tenant RLS + document ACL RLS
 *   worker → atlas_worker (worker) tenant RLS only
 *
 * In Azure, DATABASE_ENTRA_AUTH=true replaces the password with a short-lived
 * Microsoft Entra access token obtained by the container's managed identity
 * (node-postgres accepts an async password callback, called per connection).
 */
import { DefaultAzureCredential } from "@azure/identity";
import pg from "pg";
import { getConfig } from "@/lib/config";

export type DbRole = "app" | "worker";

const pools = new Map<string, pg.Pool>();

const ENTRA_POSTGRES_SCOPE = "https://ossrdbms-aad.database.windows.net/.default";
let credential: DefaultAzureCredential | undefined;

function poolFor(connectionString: string): pg.Pool {
  let pool = pools.get(connectionString);
  if (pool) return pool;
  const config = getConfig();
  const options: pg.PoolConfig = {
    connectionString,
    max: 10,
    idleTimeoutMillis: 30_000,
    // A request that cannot get a connection fast should fail, not queue forever.
    connectionTimeoutMillis: 5_000,
    ssl: config.DATABASE_SSL ? { rejectUnauthorized: true } : undefined,
    application_name: "atlas",
  };
  const password = entraPassword();
  if (password) options.password = password;
  pool = new pg.Pool(options);
  pool.on("error", () => {
    // Idle client errors (e.g. server restart) are surfaced on next checkout.
  });
  pools.set(connectionString, pool);
  return pool;
}

/** Entra token as password, or undefined for password-based local URLs. */
function entraPassword(): (() => Promise<string>) | undefined {
  if (!getConfig().DATABASE_ENTRA_AUTH) return undefined;
  credential ??= new DefaultAzureCredential();
  return async () => (await credential!.getToken(ENTRA_POSTGRES_SCOPE)).token;
}

/**
 * Single connection for privileged, short-lived operations (migrations,
 * embedding-model registration). Same SSL / Entra token rules as the pools.
 */
export function ownerClient(connectionString: string): pg.Client {
  const config = getConfig();
  return new pg.Client({
    connectionString,
    ssl: config.DATABASE_SSL ? { rejectUnauthorized: true } : undefined,
    password: entraPassword(),
    application_name: "atlas-admin",
  });
}

export function getPool(role: DbRole): pg.Pool {
  const config = getConfig();
  return poolFor(role === "app" ? config.DATABASE_URL : config.WORKER_DATABASE_URL);
}

export async function closePools(): Promise<void> {
  await Promise.all([...pools.values()].map((p) => p.end()));
  pools.clear();
}
