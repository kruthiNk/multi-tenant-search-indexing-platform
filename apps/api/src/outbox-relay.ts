import { adminSupabase } from "./clients.js";
import { bulkQueue, realtimeQueue, type IndexJob } from "./queues.js";

interface OutboxEvent {
  id: string | number;
  tenant_id: string;
  document_id: string;
  operation: "upsert" | "delete";
  workload: "realtime" | "bulk";
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function runOutboxRelay(signal: AbortSignal) {
  while (!signal.aborted) {
    const { data, error } = await adminSupabase
      .from("index_outbox")
      .select("id,tenant_id,document_id,operation,workload")
      .is("enqueued_at", null)
      .order("created_at", { ascending: true })
      .limit(100);

    if (error) {
      console.error("Outbox poll failed", error.message);
      await sleep(2000);
      continue;
    }

    if (!data?.length) {
      await sleep(500);
      continue;
    }

    for (const event of data as OutboxEvent[]) {
      try {
        const queue = event.workload === "bulk" ? bulkQueue : realtimeQueue;
        const job: IndexJob = {
          documentId: event.document_id,
          tenantId: event.tenant_id,
          operation: event.operation
        };
        await queue.add("index-document", job, {
          jobId: String(event.id),
          attempts: 8,
          backoff: { type: "exponential", delay: 1000 },
          removeOnComplete: 1000,
          removeOnFail: 5000
        });

        const { error: updateError } = await adminSupabase
          .from("index_outbox")
          .update({ enqueued_at: new Date().toISOString() })
          .eq("id", event.id)
          .is("enqueued_at", null);
        if (updateError) {
          console.error("Outbox acknowledgement failed", { id: event.id, error: updateError.message });
        }
      } catch (error) {
        console.error("Outbox enqueue failed", { id: event.id, error });
        await sleep(1000);
        break;
      }
    }
  }
}
