/**
 * Job lifecycle on the Postgres queue: retries with backoff, dead letter,
 * permanent failures, crash recovery (stale locks), cancellation.
 */
import { afterEach, describe, expect, it } from "vitest";
import { getPool } from "@/lib/db/pool";
import { withTenant, workerContext } from "@/lib/db/tenant";
import { setQueueForTests } from "@/lib/queue";
import { insertJob, notifyJobs } from "@/lib/queue/jobs";
import { republishLostJobs } from "@/lib/queue/reaper";
import { createJobRunner, setJobStage } from "@/lib/queue/runner";
import { PermanentError, RetryableError } from "@/lib/queue/retry";
import type { JobQueue, QueueMessage } from "@/lib/queue/types";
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

  it("reschedules a throttled job no earlier than the Retry-After the service asked for", async () => {
    const job = await newJob(5);
    const runner = createJobRunner(
      {
        delete_document: async () => {
          throw new RetryableError("429 from Azure OpenAI", { status: 429, retryAfterMs: 30 * 60_000 });
        },
      },
      { backoff: { baseMs: 1_000, maxMs: 60_000 }, random: () => 1 },
    );
    await drainJobs(runner);
    const row = await jobRow(job.jobId);
    expect(row.status).toBe("queued");
    expect(row.run_after.getTime()).toBeGreaterThan(Date.now() + 29 * 60_000); // not the 1 s backoff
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

/** Stand-in for the Service Bus transport: records what would be sent to the broker. */
function fakeServiceBus() {
  const sent: QueueMessage[] = [];
  const queue: JobQueue = {
    driver: "servicebus",
    notify: async (m) => {
      sent.push(m);
    },
    consume: async () => {},
    close: async () => {},
  };
  return { queue, sent };
}

describe("Service Bus reaper during a backlog", () => {
  afterEach(() => setQueueForTests(undefined));

  it("does not re-publish healthy queued jobs of a backlog (published, merely waiting)", async () => {
    const sb = fakeServiceBus();
    setQueueForTests(sb.queue);
    const jobs = [];
    for (let i = 0; i < 30; i++) jobs.push(await newJob(5));
    await notifyJobs(jobs); // one wake-up message each, as after a big sync
    expect(sb.sent).toHaveLength(30);
    sb.sent.length = 0;
    // Catch-up: the messages wait in the broker; the rows stay queued for 10 minutes.
    await ownerQuery(
      "UPDATE ingestion_jobs SET run_after = now() - interval '10 minutes' WHERE idempotency_key LIKE 'queue-test:%'",
    );
    await republishLostJobs(sb.queue);
    await republishLostJobs(sb.queue); // the worker runs it every minute
    const ids = new Set(jobs.map((j) => j.jobId));
    expect(sb.sent.filter((m) => ids.has(m.jobId))).toHaveLength(0);
  });

  it("re-publishes, once, a due job whose wake-up message was never sent", async () => {
    const sb = fakeServiceBus();
    const lost = await newJob(5); // committed, but the send never happened (crash, broker down)
    await ownerQuery("UPDATE ingestion_jobs SET run_after = now() - interval '3 minutes' WHERE id = $1", [lost.jobId]);
    await republishLostJobs(sb.queue);
    await republishLostJobs(sb.queue);
    expect(sb.sent.filter((m) => m.jobId === lost.jobId)).toHaveLength(1);
  });

  it("reclaims a running job whose lease expired, not one whose worker still sends heartbeats", async () => {
    const sb = fakeServiceBus();
    const dead = await newJob(5);
    const alive = await newJob(5);
    await ownerQuery(
      "UPDATE ingestion_jobs SET status = 'running', locked_by = 'dead-worker', locked_at = now() - interval '20 minutes' WHERE id = $1",
      [dead.jobId],
    );
    await ownerQuery("UPDATE ingestion_jobs SET status = 'running', locked_by = 'alive', locked_at = now() WHERE id = $1", [
      alive.jobId,
    ]);
    await republishLostJobs(sb.queue);
    expect(sb.sent.map((m) => m.jobId)).toContain(dead.jobId);
    expect(sb.sent.map((m) => m.jobId)).not.toContain(alive.jobId);
    expect(await jobRow(dead.jobId)).toMatchObject({ status: "queued" });
    expect(await jobRow(alive.jobId)).toMatchObject({ status: "running" });
  });

  it("keeps the lease of a long job alive with heartbeats, and a reclaimed job's old worker cannot finish it", async () => {
    const job = await newJob(5);
    const lockedAt = async () =>
      (await ownerQuery<{ locked_at: Date }>("SELECT locked_at FROM ingestion_jobs WHERE id = $1", [job.jobId]))[0]!.locked_at;
    let firstLock: Date | undefined;
    let refreshedLock: Date | undefined;
    const runner = createJobRunner(
      {
        delete_document: async () => {
          firstLock = await lockedAt();
          await new Promise((r) => setTimeout(r, 400));
          refreshedLock = await lockedAt();
          // Meanwhile the job is reclaimed and given to another worker.
          await ownerQuery("UPDATE ingestion_jobs SET status = 'running', locked_by = 'w2' WHERE id = $1", [job.jobId]);
        },
      },
      { heartbeatMs: 50 },
    );
    const outcome = await runner({ jobId: job.jobId, organizationId: job.organizationId, type: job.type, traceContext: {} });
    expect(refreshedLock!.getTime()).toBeGreaterThan(firstLock!.getTime());
    expect(outcome).toEqual({ status: "completed" }); // the handler returned…
    expect(await jobRow(job.jobId)).toMatchObject({ status: "running" }); // …but w2 owns the row now
  });

  it("skips a duplicate delivery while the job is running (no concurrent double processing)", async () => {
    const job = await newJob(5);
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const runner = createJobRunner({
      delete_document: async () => {
        calls += 1;
        await gate;
      },
    });
    const delivery = { jobId: job.jobId, organizationId: job.organizationId, type: job.type, traceContext: {} };
    const first = runner(delivery); // Service Bus delivery #1 (job row still `queued`)
    await new Promise((r) => setTimeout(r, 200)); // #1 has started
    const duplicate = runner(delivery); // a re-published copy arrives meanwhile
    await new Promise((r) => setTimeout(r, 200));
    release();
    expect(await first).toEqual({ status: "completed" });
    expect(await duplicate).toMatchObject({ status: "skipped" });
    expect(calls).toBe(1);
  });
});
