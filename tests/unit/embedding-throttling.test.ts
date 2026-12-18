/**
 * Azure OpenAI embedding client: throttling. The client must wait what the
 * service asks for (Retry-After / retry-after-ms on 429 and 503), within a
 * bound, and must not retry requests that cannot succeed (other 4xx).
 * The HTTP layer is faked through the AI SDK's `fetch` option: no network.
 */
import { createAzure } from "@ai-sdk/azure";
import { describe, expect, it, vi } from "vitest";
import { AzureEmbeddingProvider } from "@/lib/ai/azure/provider";
import { RetryableError } from "@/lib/queue/retry";

const embeddingResponse = (dims: number) =>
  new Response(
    JSON.stringify({
      object: "list",
      data: [{ object: "embedding", index: 0, embedding: Array.from({ length: dims }, () => 0.1) }],
      model: "text-embedding-3-small",
      usage: { prompt_tokens: 3, total_tokens: 3 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
const throttled = (status: number, headers: Record<string, string>) =>
  new Response(JSON.stringify({ error: { code: String(status), message: "Rate limit reached" } }), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

function provider(responses: Response[], sleep = vi.fn(async (_ms: number) => {})) {
  const fetchMock = vi.fn(async () => responses.shift()!);
  const client = createAzure({ baseURL: "https://example.openai.azure.com/openai", apiKey: "test", fetch: fetchMock });
  return { embedder: new AzureEmbeddingProvider(client, "embed", 4, { sleep, random: () => 1 }), fetchMock, sleep };
}

describe("Azure embedding client throttling", () => {
  it("waits the Retry-After of a 429 before retrying", async () => {
    const { embedder, fetchMock, sleep } = provider([throttled(429, { "retry-after": "7" }), embeddingResponse(4)]);
    const r = await embedder.embed(["hello"]);
    expect(r.vectors).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([7_000]);
  });

  it("prefers retry-after-ms (Azure OpenAI) and honours it on 503 too", async () => {
    const { embedder, sleep } = provider([
      throttled(503, { "retry-after-ms": "1500", "retry-after": "2" }),
      embeddingResponse(4),
    ]);
    await embedder.embed(["hello"]);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([1_500]);
  });

  it("does not wait longer than the bound: hands the job back to the queue with the requested delay", async () => {
    const { embedder, fetchMock, sleep } = provider([throttled(429, { "retry-after": "3600" }), embeddingResponse(4)]);
    const error = await embedder.embed(["hello"]).catch((e) => e);
    expect(error).toBeInstanceOf(RetryableError);
    expect(error.retryAfterMs).toBe(3_600_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("does not retry a request the service rejected (400)", async () => {
    const { embedder, fetchMock } = provider([throttled(400, {}), embeddingResponse(4)]);
    await expect(embedder.embed(["hello"])).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
