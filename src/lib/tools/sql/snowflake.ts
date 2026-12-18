/**
 * Snowflake SQL API v2 client — ⚠ requires credentials (key-pair auth).
 * Tested against fixture responses only.
 *
 *   POST https://<account>.snowflakecomputing.com/api/v2/statements
 *   Authorization: Bearer <JWT>
 *   X-Snowflake-Authorization-Token-Type: KEYPAIR_JWT
 *   body: { statement, bindings, warehouse, role, database, schema, timeout }
 *
 * The JWT is signed (RS256) with the service user's private key:
 *   iss = <ACCOUNT>.<USER>.SHA256:<base64 sha256 of the public key DER>
 *   sub = <ACCOUNT>.<USER>, lifetime ≤ 1 hour.
 * Use a dedicated read-only role that can only SELECT the governed views, and
 * a small warehouse with a statement timeout and resource monitor (cost).
 */
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { httpJson } from "@/lib/connectors/http";

export interface SnowflakeConfig {
  account: string; // e.g. "MYORG-MYACCOUNT"
  user: string;
  privateKeyPem: string;
  warehouse: string;
  role: string;
  database: string;
  schema: string;
}

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");

export function snowflakeJwt(c: SnowflakeConfig, now = Date.now()): string {
  const key = createPrivateKey(c.privateKeyPem);
  const publicDer = createPublicKey(key).export({ type: "spki", format: "der" });
  const fingerprint = `SHA256:${createHash("sha256").update(publicDer).digest("base64")}`;
  const account = c.account.toUpperCase().replace(/\.global$/, "");
  const user = c.user.toUpperCase();
  const iat = Math.floor(now / 1000);
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = b64url(
    JSON.stringify({ iss: `${account}.${user}.${fingerprint}`, sub: `${account}.${user}`, iat, exp: iat + 3600 }),
  );
  const signature = sign("RSA-SHA256", Buffer.from(`${header}.${payload}`), key).toString("base64url");
  return `${header}.${payload}.${signature}`;
}

interface StatementResponse {
  resultSetMetaData: { numRows: number; rowType: { name: string; type: string }[] };
  data: (string | null)[][];
  statementHandle: string;
}

export async function runSnowflakeStatement(
  c: SnowflakeConfig,
  statement: string,
  bindings: Record<string, { type: string; value: string }>,
  f: typeof fetch = fetch,
): Promise<Record<string, string | null>[]> {
  const r = await httpJson<StatementResponse>(`https://${c.account.toLowerCase()}.snowflakecomputing.com/api/v2/statements`, {
    fetch: f,
    method: "POST",
    headers: {
      Authorization: `Bearer ${snowflakeJwt(c)}`,
      "X-Snowflake-Authorization-Token-Type": "KEYPAIR_JWT",
      "User-Agent": "atlas-rag/1.0",
    },
    body: { statement, bindings, timeout: 30, warehouse: c.warehouse, role: c.role, database: c.database, schema: c.schema },
  });
  // The SQL API returns every value as a string; column names are upper-case.
  const cols = r.resultSetMetaData.rowType.map((t) => t.name.toLowerCase());
  return r.data.map((row) => Object.fromEntries(cols.map((name, i) => [name, row[i] ?? null])));
}
