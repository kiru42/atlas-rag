/**
 * Azure Service Bus transport (QUEUE_DRIVER=servicebus).
 *
 * - Auth: managed identity (DefaultAzureCredential) with the "Azure Service
 *   Bus Data Sender/Receiver" roles. No connection strings.
 * - Messages carry only ids: { jobId, organizationId, type } + traceparent.
 * - Backoff: the runner computes the delay; we *schedule* a new message for
 *   that time and complete the current one (Service Bus redelivery itself is
 *   immediate, so it cannot implement backoff on its own).
 * - Duplicates (a re-published or redelivered message) are harmless: the
 *   runner starts only a `queued` job, so a copy that arrives while the job
 *   runs, or after it finished, is skipped and completed.
 * - Dead letter: exhausted/permanent failures are moved to the queue's
 *   dead-letter sub-queue with a reason, in addition to the job row status.
 *   maxDeliveryCount on the queue (Terraform) is the safety net for crashes.
 *
 * Requires Azure resources: not exercised by the local test-suite. The
 * transport-independent lifecycle (runner.ts) is covered by integration tests.
 */
import { DefaultAzureCredential } from "@azure/identity";
import { ServiceBusClient, type ServiceBusReceivedMessage } from "@azure/service-bus";
import { log } from "@/lib/telemetry/logger";
import { captureTraceContext } from "@/lib/telemetry/tracing";
import { markJobsPublished } from "./jobs";
import type { ConsumeOptions, JobQueue, JobRunner, QueueMessage } from "./types";

export class ServiceBusJobQueue implements JobQueue {
  readonly driver = "servicebus" as const;
  private readonly client: ServiceBusClient;
  private readonly sender;

  constructor(
    fullyQualifiedNamespace: string,
    private readonly queueName: string,
  ) {
    this.client = new ServiceBusClient(fullyQualifiedNamespace, new DefaultAzureCredential());
    this.sender = this.client.createSender(queueName);
  }

  async notify(message: QueueMessage, delayMs = 0): Promise<void> {
    const sbMessage = {
      body: message,
      contentType: "application/json",
      // Duplicate detection (if enabled on the queue) collapses double sends.
      messageId: `${message.jobId}:${Date.now() + delayMs}`,
      applicationProperties: { ...captureTraceContext(), jobType: message.type },
    };
    if (delayMs > 0) await this.sender.scheduleMessages(sbMessage, new Date(Date.now() + delayMs));
    else await this.sender.sendMessages(sbMessage);
  }

  async consume(run: JobRunner, { concurrency, signal }: ConsumeOptions): Promise<void> {
    const receiver = this.client.createReceiver(this.queueName, { receiveMode: "peekLock" });
    const subscription = receiver.subscribe(
      {
        processMessage: async (msg: ServiceBusReceivedMessage) => {
          const body = msg.body as QueueMessage;
          const traceContext = Object.fromEntries(
            Object.entries(msg.applicationProperties ?? {}).filter(([k]) => k === "traceparent" || k === "tracestate"),
          ) as Record<string, string>;
          const outcome = await run({ ...body, traceContext });
          if (outcome.status === "retry") {
            await this.notify(body, outcome.delayMs);
            await markJobsPublished([body.jobId]); // the retry's message is scheduled
            await receiver.completeMessage(msg);
          } else if (outcome.status === "dead_lettered" || outcome.status === "failed") {
            await receiver.deadLetterMessage(msg, {
              deadLetterReason: outcome.status,
              deadLetterErrorDescription: outcome.error.slice(0, 1000),
            });
          } else {
            await receiver.completeMessage(msg);
          }
        },
        processError: async (args) => {
          log.error("servicebus.error", { source: args.errorSource, error: args.error });
        },
      },
      { autoCompleteMessages: false, maxConcurrentCalls: concurrency },
    );
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    await subscription.close();
    await receiver.close();
  }

  async close(): Promise<void> {
    await this.sender.close();
    await this.client.close();
  }
}
