/**
 * Job lifecycle on the Postgres queue: retries with backoff, dead letter,
 * permanent failures, crash recovery (stale locks), cancellation.
 */
import { afterEach, describe, expect, it } from "vitest";
import { getPool } from "@/lib/db/pool";
import { withTenant, workerContext } from "@/lib/db/tenant";
import { insertJob } from "@/lib/queue/jobs";
import { createJobRunner, setJobStage } from "@/lib/queue/runner";
import { PermanentError, RetryableError } from "@/lib/queue/retry";
import { drainJobs } from "@/worker/drain";
import { ownerQuery, principal } from "./helpers";

let counter = 0;
async function newJob(maxAttempts = 3) {
  const bob = await principal("bob@contoso.example");
  counter += 1;
  return withTenant("worker", workerContext(bob.organizationId), (tx) =>
    insertJob(tx, {
      organizationId: bob.organizationId,
      type: "delete_document",
      idempotencyKey: `queue-test:${Date.now()}:${counter}`,
      maxAttempts,
    }),
  );
}
const jobRow = async (id: string) =>
  (
    await ownerQuery<{ status: string; attempts: number; last_error: string | null; run_after: Date }>(
      "SELECT status, attempts, last_error, run_after FROM ingestion_jobs WHERE id = $1",
      [id],
    )
  )[0]!;
const makeDue = (id: string) =>
  ownerQuery("UPDATE ingestion_jobs SET run_after = now() - interval '1 second' WHERE id = $1", [id]);

afterEach(async () => {
  await ownerQuery("DELETE FROM ingestion_jobs WHERE idempotency_key LIKE 'queue-test:%'");
});

describe("job runner", () => {
  it("deduplicates jobs by idempotency key", async () => {
    const bob = await principal("bob@contoso.example");
    const spec = { organizationId: bob.organizationId, type: "delete_document" as const, idempotencyKey: "queue-test:dup" };
    const a = await withTenant("worker", workerContext(bob.organizationId), (tx) => insertJob(tx, spec));
    const b = await withTenant("worker", workerContext(bob.organizationId), (tx) => insertJob(tx, spec));
    expect(a.created).toBe(true);
    expect(b).toMatchObject({ created: false, jobId: a.jobId });
  });

  it("retries retryable failures with backoff, then dead-letters", async () => {
    const job = await newJob(3);
    let calls = 0;
    const runner = createJobRunner(
      {
        delete_document: async () => {
          calls += 1;
          throw new RetryableError("embedding API throttled", { status: 429 });
        },
      },
      { backoff: { baseMs: 60_000, maxMs: 60_000 }, random: () => 1 },
    );
    await drainJobs(runner);
    let row = await jobRow(job.jobId);
    expect(row).toMatchObject({ status: "queued", attempts: 1, last_error: "embedding API throttled" });
    expect(row.run_after.getTime()).toBeGreaterThan(Date.now() + 50_000); // backoff honoured

    await makeDue(job.jobId);
    await drainJobs(runner);
    await makeDue(job.jobId);
    await drainJobs(runner);
    row = await jobRow(job.jobId);
    expect(row).toMatchObject({ status: "dead_lettered", attempts: 3 });
    expect(calls).toBe(3);
  });

  it("does not retry permanent failures", async () => {
    const job = await newJob(5);
    const runner = createJobRunner({
      delete_document: async () => {
        throw new PermanentError("unsupported file format");
      },
    });
    await drainJobs(runner);
    expect(await jobRow(job.jobId)).toMatchObject({ status: "failed", attempts: 1 });
  });

  it("recovers jobs from a crashed worker after the visibility timeout", async () => {
    const job = await newJob(5);
    // Simulate a crash: claimed and left `running` 20 minutes ago.
    await ownerQuery(
      "UPDATE ingestion_jobs SET status = 'running', locked_by = 'dead-worker', locked_at = now() - interval '20 minutes' WHERE id = $1",
      [job.jobId],
    );
    const claimed = await getPool("worker").query("SELECT id FROM app_claim_jobs('w2', 10, 600)");
    expect(claimed.rows.map((r) => r.id)).toContain(job.jobId);
  });

  it("does not steal a job that is legitimately running", async () => {
    const job = await newJob(5);
    await ownerQuery("UPDATE ingestion_jobs SET status = 'running', locked_by = 'alive', locked_at = now() WHERE id = $1", [
      job.jobId,
    ]);
    const claimed = await getPool("worker").query("SELECT id FROM app_claim_jobs('w2', 10, 600)");
    expect(claimed.rows.map((r) => r.id)).not.toContain(job.jobId);
  });

  it("stops at the next stage boundary when an admin cancels the job", async () => {
    const job = await newJob(5);
    let reachedSecondStage = false;
    const runner = createJobRunner({
      delete_document: async (row) => {
        await setJobStage(row, "deleting");
        await ownerQuery("UPDATE ingestion_jobs SET status = 'cancelled' WHERE id = $1", [row.id]);
        await setJobStage(row, "indexing");
        reachedSecondStage = true;
      },
    });
    const outcomes = await drainJobs(runner);
    expect(outcomes).toContainEqual({ status: "skipped", reason: "cancelled" });
    expect(reachedSecondStage).toBe(false);
    expect((await jobRow(job.jobId)).status).toBe("cancelled");
  });
});
