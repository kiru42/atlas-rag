import { describe, expect, it, vi } from "vitest";
import { computeBackoffMs, isRetryableError, PermanentError, RetryableError, withRetry } from "@/lib/queue/retry";

describe("computeBackoffMs (exponential backoff with full jitter)", () => {
  it("grows exponentially and is capped", () => {
    const noJitter = () => 1; // random() → 1 gives the upper bound
    expect(computeBackoffMs(1, { baseMs: 1000, maxMs: 60_000 }, noJitter)).toBe(1000);
    expect(computeBackoffMs(2, { baseMs: 1000, maxMs: 60_000 }, noJitter)).toBe(2000);
    expect(computeBackoffMs(5, { baseMs: 1000, maxMs: 60_000 }, noJitter)).toBe(16_000);
    expect(computeBackoffMs(20, { baseMs: 1000, maxMs: 60_000 }, noJitter)).toBe(60_000);
  });

  it("spreads retries uniformly in [0, cap] (full jitter)", () => {
    expect(computeBackoffMs(3, { baseMs: 1000, maxMs: 60_000 }, () => 0.5)).toBe(2000);
    expect(computeBackoffMs(3, { baseMs: 1000, maxMs: 60_000 }, () => 0)).toBe(0);
  });
});

describe("isRetryableError", () => {
  it("classifies HTTP statuses", () => {
    expect(isRetryableError(new RetryableError("429", { status: 429 }))).toBe(true);
    expect(isRetryableError(Object.assign(new Error("x"), { status: 503 }))).toBe(true);
    expect(isRetryableError(Object.assign(new Error("x"), { status: 400 }))).toBe(false);
    expect(isRetryableError(new PermanentError("unsupported file"))).toBe(false);
  });

  it("retries unknown errors (network resets) by default", () => {
    expect(isRetryableError(new Error("ECONNRESET"))).toBe(true);
  });
});

describe("withRetry", () => {
  it("retries retryable failures then succeeds", async () => {
    const sleep = vi.fn(async () => {});
    let calls = 0;
    const result = await withRetry(
      async () => {
        calls += 1;
        if (calls < 3) throw new RetryableError("throttled", { status: 429 });
        return "ok";
      },
      { retries: 5, baseMs: 10, maxMs: 100, sleep, random: () => 1 },
    );
    expect(result).toBe("ok");
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("honours Retry-After when the server provides it", async () => {
    const sleep = vi.fn(async () => {});
    let calls = 0;
    await withRetry(
      async () => {
        calls += 1;
        if (calls === 1) throw new RetryableError("throttled", { status: 429, retryAfterMs: 7000 });
        return 1;
      },
      { retries: 2, baseMs: 10, maxMs: 100, sleep, random: () => 1 },
    );
    expect(sleep).toHaveBeenCalledWith(7000);
  });

  it("does not retry permanent failures", async () => {
    const fn = vi.fn(async () => {
      throw new PermanentError("bad input");
    });
    await expect(withRetry(fn, { retries: 5, sleep: async () => {} })).rejects.toThrow("bad input");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("gives up after the configured number of retries", async () => {
    const fn = vi.fn(async () => {
      throw new RetryableError("down", { status: 503 });
    });
    await expect(withRetry(fn, { retries: 2, sleep: async () => {} })).rejects.toThrow("down");
    expect(fn).toHaveBeenCalledTimes(3);
  });
});
