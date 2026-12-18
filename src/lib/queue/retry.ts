/**
 * Retry primitives shared by connectors (HTTP calls), the embedding client and
 * the job queue.
 *
 * Backoff uses "full jitter" (AWS Architecture Blog, "Exponential Backoff And
 * Jitter"): sleep = random(0, min(cap, base · 2^(attempt-1))). Jitter spreads
 * retries of many workers so they do not hammer a throttled API in lock-step.
 */

export class RetryableError extends Error {
  readonly status?: number;
  readonly retryAfterMs?: number;
  constructor(message: string, opts: { status?: number; retryAfterMs?: number; cause?: unknown } = {}) {
    super(message, { cause: opts.cause });
    this.name = "RetryableError";
    this.status = opts.status;
    this.retryAfterMs = opts.retryAfterMs;
  }
}

/** Never retried: bad input, unsupported format, revoked credentials... */
export class PermanentError extends Error {
  constructor(message: string, opts: { cause?: unknown } = {}) {
    super(message, { cause: opts.cause });
    this.name = "PermanentError";
  }
}

export interface BackoffOptions {
  baseMs?: number;
  maxMs?: number;
}

export function computeBackoffMs(attempt: number, o: BackoffOptions = {}, random: () => number = Math.random): number {
  const base = o.baseMs ?? 1_000;
  const cap = o.maxMs ?? 5 * 60_000;
  const ceiling = Math.min(cap, base * 2 ** Math.max(0, attempt - 1));
  return Math.round(random() * ceiling);
}

const RETRYABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504]);

export function isRetryableError(error: unknown): boolean {
  if (error instanceof PermanentError) return false;
  if (error instanceof RetryableError) return true;
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status === "number") return RETRYABLE_STATUS.has(status);
  // Unknown errors (socket resets, DNS hiccups) are retried: a bounded number
  // of retries followed by dead-lettering is safer than dropping work.
  return true;
}

/** Parses an HTTP Retry-After header (seconds or HTTP date). */
export function parseRetryAfter(value: string | null, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

export interface RetryOptions extends BackoffOptions {
  retries: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  onRetry?: (error: unknown, attempt: number, delayMs: number) => void;
  /**
   * Longest Retry-After this caller is willing to wait in-process. A longer
   * one is not shortened (that would ignore the server): the error is thrown
   * at once, still carrying retryAfterMs, so the job queue reschedules it.
   */
  maxRetryAfterMs?: number;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function withRetry<T>(fn: (attempt: number) => Promise<T>, o: RetryOptions): Promise<T> {
  const sleep = o.sleep ?? defaultSleep;
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (error) {
      if (attempt > o.retries || !isRetryableError(error)) throw error;
      const retryAfter = error instanceof RetryableError ? error.retryAfterMs : undefined;
      if (retryAfter !== undefined && o.maxRetryAfterMs !== undefined && retryAfter > o.maxRetryAfterMs) throw error;
      const delay = retryAfter ?? computeBackoffMs(attempt, o, o.random);
      o.onRetry?.(error, attempt, delay);
      await sleep(delay);
    }
  }
}
