import { getConfig } from "@/lib/config";
import { PostgresJobQueue } from "./postgres-queue";
import { ServiceBusJobQueue } from "./service-bus-queue";
import type { JobQueue } from "./types";

let queue: JobQueue | undefined;

export function getQueue(): JobQueue {
  if (queue) return queue;
  const c = getConfig();
  queue =
    c.QUEUE_DRIVER === "servicebus" ? new ServiceBusJobQueue(c.SERVICE_BUS_FQDN!, c.SERVICE_BUS_QUEUE) : new PostgresJobQueue();
  return queue;
}

export function setQueueForTests(q: JobQueue | undefined): void {
  queue = q;
}
