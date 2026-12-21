import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { createQueues, errorCode, intEnv, log, type Lane, type Operation, type Queues } from './queues.js';
import { getWorkerClient } from './worker-clients.js';

interface OutboxRow {
  id: number | string;
  tenant_id: string;
  document_id: string;
  op: Operation;
  doc_version: number | string;
  lane: Lane;
}

export async function relayBatch(queues: Queues, lane: Lane): Promise<number> {
  const admin = getWorkerClient();
  const limit = intEnv('OUTBOX_BATCH_SIZE', 100, 1, 500);
  const workerId = process.env.HOSTNAME?.slice(0, 100) || `relay-${process.pid}`;
  const { data, error } = await admin.rpc('claim_outbox_events', {
    p_limit: limit,
    p_worker: workerId,
    p_lease: '60 seconds',
    p_lane: lane,
  });

  if (error) throw error;

  for (const raw of (data ?? []) as OutboxRow[]) {
    const id = String(raw.id);
    try {
      await queues.publish(lane, {
        outboxId: id,
        tenantId: raw.tenant_id,
        documentId: raw.document_id,
        operation: raw.op,
        version: Number(raw.doc_version),
      });
    } catch (publishError) {
      const { error: failError } = await admin.rpc('fail_outbox_event', {
        p_id: id,
        p_error: errorCode(publishError),
      });
      if (failError) log('outbox_failure_record_failed', { outboxId: id, error: errorCode(failError) });
      log('outbox_publish_failed', { outboxId: id, lane, error: errorCode(publishError) });
    }
  }
  return data?.length ?? 0;
}

export async function runOutboxRelay(signal: AbortSignal): Promise<void> {
  const pollMs = intEnv('OUTBOX_POLL_MS', 500, 50, 60_000);
  const queues = createQueues();
  try {
    while (!signal.aborted) {
      try {
        // Separate lane claims keep a bulk backlog from delaying interactive events.
        const realtime = await relayBatch(queues, 'realtime');
        const bulk = await relayBatch(queues, 'bulk');
        if (realtime + bulk === 0) await sleep(pollMs, undefined, { signal });
      } catch (error) {
        if (!signal.aborted) {
          log('outbox_poll_failed', { error: errorCode(error) });
          await sleep(pollMs, undefined, { signal }).catch(() => {});
        }
      }
    }
  } finally {
    await queues.close();
  }
}

async function main() {
  getWorkerClient();
  const stop = new AbortController();
  process.once('SIGINT', () => stop.abort());
  process.once('SIGTERM', () => stop.abort());
  await runOutboxRelay(stop.signal);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    log('relay_fatal', { error: errorCode(error) });
    process.exit(1);
  });
}
