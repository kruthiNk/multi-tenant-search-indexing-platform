/**
 * apps/api/src/clients.ts
 *
 * External clients: Supabase (token validation + per-request user clients) and Redis.
 *
 * There is deliberately NO service-role client in this module. Every database
 * call made on behalf of a user goes through createUserClient(), which sends the
 * caller's own JWT, so Postgres evaluates RLS as that user.
 */
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { Redis } from 'ioredis';
import { config, logger } from './config.js';

const authOptions = {
  persistSession: false,
  autoRefreshToken: false,
  detectSessionInUrl: false,
} as const;

/**
 * Used only to ask Supabase Auth "is this access token valid, and whose is it?".
 * It carries no user identity of its own and is never used for data queries.
 */
export const authClient: SupabaseClient = createClient(config.supabase.url, config.supabase.anonKey, {
  auth: authOptions,
});

/**
 * Creates a client that acts as the caller. Build one per request, never share
 * it across requests. The anon key identifies the project; the Authorization
 * header carries the user's JWT, which is what PostgREST uses to set the
 * Postgres role and `auth.uid()` for RLS.
 */
export function createUserClient(accessToken: string): SupabaseClient {
  return createClient(config.supabase.url, config.supabase.anonKey, {
    auth: authOptions,
    global: { headers: { Authorization: `Bearer ${accessToken}` } },
  });
}

// ---------------------------------------------------------------------------
// Redis
// ---------------------------------------------------------------------------
export const redis = new Redis(config.redisUrl, {
  // Fail fast instead of letting requests hang behind a dead Redis; rate-limit
  // behaviour on failure is governed by RATE_LIMIT_FAIL_OPEN.
  enableOfflineQueue: false,
  maxRetriesPerRequest: 1,
  commandTimeout: 1_000,
  connectTimeout: 5_000,
  retryStrategy: (attempt) => Math.min(attempt * 200, 3_000),
});

let lastRedisErrorLog = 0;
redis.on('error', (err: Error) => {
  // ioredis emits one error per reconnect attempt; keep the log readable.
  const now = Date.now();
  if (now - lastRedisErrorLog > 10_000) {
    lastRedisErrorLog = now;
    logger.warn('redis_error', { err });
  }
});
redis.on('ready', () => logger.info('redis_ready'));

export function waitForRedisReady(timeoutMs: number): Promise<void> {
  if (redis.status === 'ready') return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      redis.off('ready', onReady);
      reject(new Error(`Redis not ready after ${timeoutMs}ms`));
    }, timeoutMs);
    const onReady = () => {
      clearTimeout(timer);
      resolve();
    };
    redis.once('ready', onReady);
  });
}

export async function closeRedis(): Promise<void> {
  try {
    await redis.quit();
  } catch {
    redis.disconnect();
  }
}
