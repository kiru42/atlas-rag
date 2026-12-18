/**
 * Secret resolution for connector credentials. The database only stores a
 * reference (source_connections.secret_ref):
 *   "env:JIRA_API_TOKEN"      → process.env (local development)
 *   "kv:confluence-api-token" → Azure Key Vault secret (KEY_VAULT_URL), read
 *                               with the worker's managed identity
 */
import { DefaultAzureCredential } from "@azure/identity";

export async function resolveSecret(ref: string): Promise<string> {
  const [scheme, name] = ref.split(/:(.*)/s);
  if (scheme === "env" && name) {
    const value = process.env[name];
    if (!value) throw new Error(`secret ${ref} is not set`);
    return value;
  }
  if (scheme === "kv" && name) {
    const vault = process.env.KEY_VAULT_URL;
    if (!vault) throw new Error("KEY_VAULT_URL is not configured");
    const token = await new DefaultAzureCredential().getToken("https://vault.azure.net/.default");
    const res = await fetch(`${vault.replace(/\/$/, "")}/secrets/${encodeURIComponent(name)}?api-version=7.4`, {
      headers: { Authorization: `Bearer ${token.token}` },
    });
    if (!res.ok) throw new Error(`Key Vault returned ${res.status} for ${name}`);
    return ((await res.json()) as { value: string }).value;
  }
  throw new Error(`unsupported secret reference ${ref}`);
}
