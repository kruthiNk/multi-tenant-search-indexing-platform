import { randomUUID } from 'node:crypto';
import cors from 'cors';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import { RedisStore } from 'rate-limit-redis';
import { requireAuth } from './auth.js';
import { closeRedis, redis } from './clients.js';
import { config, logger } from './config.js';
import { createEmbedder } from './embedding.js';
import { createElasticsearch, indexName } from './indexer.js';
import { createV1Router } from './routes.js';
import { HttpError, errorBody } from './types.js';

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', config.trustProxy);

app.use((req, res, next) => {
  req.id = randomUUID();
  res.setHeader('X-Request-Id', req.id);
  next();
});

app.use(cors({
  credentials: true,
  origin(origin, callback) {
    if (!origin || config.corsOrigins.includes(origin)) {
      callback(null, true);
      return;
    }
    callback(new HttpError(403, 'origin_not_allowed', 'This origin is not allowed.'));
  },
}));
app.use(express.json({ limit: config.bodyLimit, strict: true }));

app.get('/api/health', (_req, res) => res.json({ status: 'ok' }));

function redisStore(prefix: string) {
  return new RedisStore({
    prefix,
    sendCommand: (command: string, ...args: string[]) =>
      redis.call(command, ...args) as Promise<number>,
  });
}

app.use('/api', rateLimit({
  windowMs: config.rateLimit.windowMs,
  limit: config.rateLimit.ipMax,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  passOnStoreError: config.rateLimit.failOpen,
  store: redisStore('rl:ip:'),
}));

const elastic = createElasticsearch();
const searchDeps = { es: elastic, embedder: createEmbedder(), index: indexName() };

app.use('/api', requireAuth, rateLimit({
  windowMs: config.rateLimit.windowMs,
  limit: config.rateLimit.userMax,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  passOnStoreError: config.rateLimit.failOpen,
  keyGenerator: (req) => req.auth?.userId ?? req.ip ?? 'unknown',
  store: redisStore('rl:user:'),
}), createV1Router({
  searchDeps,
  bulkLimiter: rateLimit({
    windowMs: config.rateLimit.windowMs,
    limit: config.rateLimit.bulkMax,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    passOnStoreError: config.rateLimit.failOpen,
    keyGenerator: (req) => req.auth?.userId ?? req.ip ?? 'unknown',
    store: redisStore('rl:bulk:'),
  }),
}));

app.use((_req, _res, next) => next(new HttpError(404, 'not_found', 'Route not found.')));
app.use((error: unknown, req: express.Request, res: express.Response, _next: express.NextFunction) => {
  const known = error instanceof HttpError ? error : null;
  if (!known) {
    logger.error('request_failed', { request_id: req.id, error_name: error instanceof Error ? error.name : 'unknown' });
  }
  for (const [name, value] of Object.entries(known?.headers ?? {})) res.setHeader(name, value);
  res.status(known?.status ?? 500).json(errorBody(
    known?.code ?? 'internal_error',
    known?.message ?? 'An unexpected error occurred.',
    known?.details,
    req.id,
  ));
});

const server = app.listen(config.port, () => {
  logger.info('api_started', { port: config.port });
});

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('api_shutdown_started', { signal });
  const timeout = setTimeout(() => process.exit(1), config.shutdownTimeoutMs);
  timeout.unref();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await elastic.close();
  await closeRedis();
  clearTimeout(timeout);
}

process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));
