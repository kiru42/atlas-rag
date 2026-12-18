/**
 * HTTP helper for connectors and tools: JSON, timeouts, rate limits.
 *   429 / 503 → RetryableError honouring Retry-After
 *   401 / 403 → ConnectorAuthError (permanent, admin must fix credentials)
 *   410       → GoneError carrying the Location header (e.g. expired Graph delta token)
 *   other 4xx → PermanentError
 */
import { PermanentError, RetryableError, parseRetryAfter, withRetry } from "@/lib/queue/retry";
import { ConnectorAuthError } from "./types";

/** 410 Gone: the resource (or the delta token) is no longer valid. `location` is where to start over, if given. */
export class GoneError extends PermanentError {
  constructor(
    message: string,
    readonly location: string | null,
  ) {
    super(message);
    this.name = "GoneError";
  }
}

export interface HttpOptions {
  fetch: typeof fetch;
  headers?: Record<string, string>;
  method?: string;
  body?: unknown;
  timeoutMs?: number;
  retries?: number;
  signal?: AbortSignal;
}

async function once(url: string, o: HttpOptions): Promise<Response> {
  const timeout = AbortSignal.timeout(o.timeoutMs ?? 30_000);
  const signal = o.signal ? AbortSignal.any([o.signal, timeout]) : timeout;
  const res = await o.fetch(url, {
    method: o.method ?? "GET",
    headers: { Accept: "application/json", ...(o.body ? { "Content-Type": "application/json" } : {}), ...o.headers },
    body: o.body ? JSON.stringify(o.body) : undefined,
    signal,
  });
  if (res.ok) return res;
  const detail = (await res.text().catch(() => "")).slice(0, 300);
  if (res.status === 401 || res.status === 403)
    throw new ConnectorAuthError(`${res.status} from ${new URL(url).host}: ${detail}`);
  if (res.status === 429 || res.status >= 500) {
    throw new RetryableError(`${res.status} from ${new URL(url).host}`, {
      status: res.status,
      retryAfterMs: parseRetryAfter(res.headers.get("retry-after")),
    });
  }
  if (res.status === 410) throw new GoneError(`410 from ${new URL(url).host}: ${detail}`, res.headers.get("location"));
  throw new PermanentError(`${res.status} from ${new URL(url).host}: ${detail}`);
}

export function httpRequest(url: string, o: HttpOptions): Promise<Response> {
  return withRetry(() => once(url, o), { retries: o.retries ?? 3, baseMs: 500, maxMs: 20_000 });
}

export async function httpJson<T>(url: string, o: HttpOptions): Promise<T> {
  return (await httpRequest(url, o)).json() as Promise<T>;
}

export async function httpBytes(url: string, o: HttpOptions): Promise<Uint8Array> {
  return new Uint8Array(await (await httpRequest(url, { ...o, headers: { Accept: "*/*", ...o.headers } })).arrayBuffer());
}
