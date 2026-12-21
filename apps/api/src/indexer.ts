import { Worker } from "bullmq";
import { adminSupabase, elastic, redis } from "./clients.js";
import { config } from "./config.js";
import { embedText } from "./embedding.js";
import type { IndexJob } from "./queues.js";
import type { SearchDocument } from "./types.js";

async function ensureIndex() {
  const exists = await elastic.indices.exists({ index: config.ELASTICSEARCH_INDEX });
  if (exists) return;

  await elastic.indices.create({
    index: config.ELASTICSEARCH_INDEX,
    mappings: {
      properties: {
        id: { type: "keyword" },
        tenant_id: { type: "keyword" },
        title: { type: "text" },
        content: { type: "text" },
        category: { type: "keyword" },
        metadata: { type: "object", dynamic: true },
        updated_at: { type: "date" },
        embedding: {
          type: "dense_vector",
          dims: config.EMBEDDING_DIMENSIONS,
          index: true,
          similarity: "cosine"
        }
      }
    }
  });
}

async function processIndexJob(job: IndexJob) {
  if (job.operation === "delete") {
    await elastic.delete({
      index: config.ELASTICSEARCH_INDEX,
      id: job.documentId,
      routing: job.tenantId,
      refresh: false
    }).catch((error: { statusCode?: number }) => {
      if (error.statusCode !== 404) throw error;
    });
    return;
  }

  const { data, error } = await adminSupabase
    .from("documents")
    .select("id,tenant_id,title,content,category,metadata,updated_at")
    .eq("id", job.documentId)
    .eq("tenant_id", job.tenantId)
    .maybeSingle();
  if (error) throw error;
  if (!data) {
    await processIndexJob({ ...job, operation: "delete" });
    return;
  }

  const document = data as SearchDocument;
  const body: SearchDocument = { ...document };
  if (config.EMBEDDING_API_KEY) {
    body.embedding = await embedText(`${document.title}\n${document.content}`);
  }

  await elastic.index({
    index: config.ELASTICSEARCH_INDEX,
    id: document.id,
    routing: document.tenant_id,
    document: body,
    refresh: false
  });
}

export async function startIndexWorkers() {
  await ensureIndex();
  const realtime = new Worker<IndexJob>(
    "index-realtime",
    (job) => processIndexJob(job.data),
    { connection: redis, concurrency: 8 }
  );
  const bulk = new Worker<IndexJob>(
    "index-bulk",
    (job) => processIndexJob(job.data),
    { connection: redis, concurrency: 2 }
  );

  for (const worker of [realtime, bulk]) {
    worker.on("failed", (job, error) => {
      console.error("Index job failed", { jobId: job?.id, error: error.message });
    });
  }
  return { realtime, bulk };
}
