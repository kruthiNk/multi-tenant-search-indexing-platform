import { Queue } from "bullmq";
import { redis } from "./clients.js";

export const realtimeQueue = new Queue("index-realtime", { connection: redis });
export const bulkQueue = new Queue("index-bulk", { connection: redis });

export interface IndexJob {
  documentId: string;
  tenantId: string;
  operation: "upsert" | "delete";
}
