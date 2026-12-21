import cors from "cors";
import express from "express";
import { rateLimit } from "express-rate-limit";
import { RedisStore } from "rate-limit-redis";
import { requireAuth } from "./auth.js";
import { redis } from "./clients.js";
import { config } from "./config.js";
import { startIndexWorkers } from "./indexer.js";
import { runOutboxRelay } from "./outbox-relay.js";
import { bulkQueue, realtimeQueue } from "./queues.js";
import { api } from "./routes.js";
import type { AuthenticatedRequest } from "./types.js";

const app = express();
app.disable("x-powered-by");
app.use(cors({ origin: config.WEB_ORIGIN, credentials: true }));
app.use(express.json({ limit: "2mb" }));

app.get("/api/health", (_req, res) => res.json({ status: "ok" }));

app.use("/api", rateLimit({
  windowMs: 60_000,
  limit: 300,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  store: new RedisStore({
    prefix: "rl:ip:",
    sendCommand: (command: string, ...args: string[]) => redis.call(command, ...args) as Promise<number>
  })
}));

app.use("/api", requireAuth, rateLimit({
  windowMs: 60_000,
  limit: 120,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  keyGenerator: (req) => (req as AuthenticatedRequest).user?.id ?? req.ip ?? "anonymous",
  store: new RedisStore({
    prefix: "rl:user:",
    sendCommand: (command: string, ...args: string[]) => redis.call(command, ...args) as Promise<number>
  })
}), api);

app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error("Unhandled API error", error);
  res.status(500).json({ error: "Internal server error" });
});

const workers = await startIndexWorkers();
const server = app.listen(config.PORT, () => {
  console.log(`API listening on http://localhost:${config.PORT}`);
});

const controller = new AbortController();
const relay = runOutboxRelay(controller.signal);

async function shutdown() {
  controller.abort();
  await relay;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await Promise.all([workers.realtime.close(), workers.bulk.close()]);
  await Promise.all([realtimeQueue.close(), bulkQueue.close()]);
  await redis.quit();
}

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
