import { Queue, Worker, type Processor } from 'bullmq';
import { Redis } from 'ioredis';

export type Lane = 'realtime' | 'bulk';
export type Operation = 'upsert' | 'delete';

/** A reference only. Document content and embeddings are never written to Redis. */
export interface IndexJob {
  outboxId: string;
  tenantId: string;
  documentId: string;
  operation: Operation;
  version: number;
}

export function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

export function intEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export function assertId(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) throw new Error(`invalid_${label}`);
}

/** A log-safe description. Raw client errors can carry request bodies and row values. */
export function errorCode(error: unknown): string {
  const e = error as {
    name?: string;
    code?: unknown;
    meta?: { statusCode?: number; body?: { error?: { type?: string } } };
  };
  return [e?.name, e?.code, e?.meta?.statusCode, e?.meta?.body?.error?.type]
    .filter((part) => typeof part === 'string' || typeof part === 'number')
    .join(':') || 'unknown_error';
}

export function log(event: string, fields: Record<string, string | number> = {}): void {
  console.log(JSON.stringify({ time: new Date().toISOString(), event, ...fields }));
}

const QUEUE_NAMES: Record<Lane, string> = { realtime: 'index-realtime', bulk: 'index-bulk' };
const prefix = () => process.env.QUEUE_PREFIX?.trim() || 'platform';

function connect(role: 'producer' | 'worker'): Redis {
  const connection = new Redis(requiredEnv('REDIS_URL'), {
    // Producers fail so the outbox can retry. BullMQ workers require null.
    maxRetriesPerRequest: role === 'worker' ? null : 1,
  });
  connection.on('error', (error) => log('redis_error', { role, error: errorCode(error) }));
  return connection;
}

export function createQueues() {
  const connection = connect('producer');
  const make = (lane: Lane) => {
    const queue = new Queue<IndexJob>(QUEUE_NAMES[lane], {
      connection,
      prefix: prefix(),
      defaultJobOptions: {
        attempts: lane === 'realtime' ? 5 : 8,
        backoff: { type: 'exponential', delay: lane === 'realtime' ? 1_000 : 5_000 },
        removeOnComplete: { age: 3_600, count: 10_000 },
        removeOnFail: { age: 7 * 86_400, count: 10_000 },
      },
    });
    queue.on('error', (error) => log('queue_error', { lane, error: errorCode(error) }));
    return queue;
  };
  const queues = { realtime: make('realtime'), bulk: make('bulk') };

  return {
    /** Safe to repeat: the job ID is derived from the outbox row. */
    async publish(lane: Lane, job: IndexJob): Promise<void> {
      const queue = queues[lane];
      const jobId = `outbox-${job.outboxId}`;
      const existing = await queue.getJob(jobId);
      if (existing) {
        const state = await existing.getState();
        // A finished job would suppress redelivery of a still-unacknowledged row.
        if (state === 'failed' || state === 'completed') await existing.remove();
      }
      await queue.add(job.operation, job, { jobId });
    },
    async close(): Promise<void> {
      await Promise.all([queues.realtime.close(), queues.bulk.close()]);
      await connection.quit();
    },
  };
}

export type Queues = ReturnType<typeof createQueues>;

/** Each lane has its own worker and connection. Concurrency is per process. */
export function createWorkers(processor: Processor<IndexJob>) {
  const concurrency: Record<Lane, number> = {
    realtime: intEnv('REALTIME_CONCURRENCY', 10, 1, 100),
    bulk: intEnv('BULK_CONCURRENCY', 2, 1, 20),
  };
  const entries = (['realtime', 'bulk'] as const).map((lane) => {
    const connection = connect('worker');
    const worker = new Worker<IndexJob>(QUEUE_NAMES[lane], processor, {
      connection,
      prefix: prefix(),
      concurrency: concurrency[lane],
      lockDuration: 60_000,
      maxStalledCount: 2,
    });
    worker.on('error', (error) => log('worker_error', { lane, error: errorCode(error) }));
    worker.on('failed', (job, error) =>
      log('job_failed', { lane, jobId: job?.id ?? 'unknown', reason: error.message }),
    );
    return { worker, connection };
  });

  return {
    async close(): Promise<void> {
      // Waits for active jobs. A killed process is covered by stalled-job recovery.
      await Promise.all(entries.map(({ worker }) => worker.close()));
      await Promise.all(entries.map(({ connection }) => connection.quit()));
    },
  };
}
