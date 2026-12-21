/**
 * apps/api/src/config.ts
 *
 * Environment parsing + validation, structured logger, and the single place
 * that names database objects.
 *
 * Environment variables
 * ---------------------
 *   NODE_ENV                development | test | production        (default: development)
 *   PORT                    HTTP port                                (default: 3001)
 *   SUPABASE_URL            https://<project-ref>.supabase.co        (required)
 *   SUPABASE_ANON_KEY       anon / publishable key ONLY              (required)
 *                           This API intentionally has no service-role key:
 *                           every user-facing query runs as the caller so RLS applies.
 *   REDIS_URL               redis[s]://[user:pass@]host:6379         (required in production)
 *   CORS_ALLOWED_ORIGINS    comma-separated exact origins            (default: local dev origins
 *                           outside production, none in production). "*" is rejected.
 *   TRUST_PROXY             number of reverse proxies in front       (default: 0)
 *   BODY_LIMIT              JSON body size cap, e.g. 2mb             (default: 2mb)
 *   BULK_MAX_DOCUMENTS      max documents per bulk request           (default: 500)
 *   RATE_LIMIT_WINDOW_MS    rate-limit window                        (default: 60000)
 *   RATE_LIMIT_IP_MAX       requests / window / client IP            (default: 300)
 *   RATE_LIMIT_USER_MAX     requests / window / authenticated user   (default: 120)
 *   RATE_LIMIT_BULK_MAX     bulk requests / window / user            (default: 10)
 *   RATE_LIMIT_FAIL_OPEN    true = keep serving if Redis is down,
 *                           false = answer 503                       (default: true)
 *   SHUTDOWN_TIMEOUT_MS     grace period before forced exit          (default: 15000)
 */
import 'dotenv/config';
import { z } from 'zod';

// ---------------------------------------------------------------------------
// Database object names. If your schema differs, this is the only place to
// change them (plus the column assumptions listed at the top of routes.ts).
// ---------------------------------------------------------------------------
export const DB = {
  tables: {
    tenants: 'tenants',
    members: 'tenant_members',
    categories: 'categories',
    documents: 'documents',
  },
  rpc: {
    /** create_tenant(p_name text, p_slug text) -> tenants row; caller becomes owner. */
    createTenant: 'create_tenant',
    /** bulk_insert_documents(p_tenant_id uuid, p_documents jsonb) */
    bulkCreateDocuments: 'bulk_insert_documents',
  },
} as const;

// ---------------------------------------------------------------------------
// Logger (JSON lines). Never pass tokens or request bodies to it.
// ---------------------------------------------------------------------------
type Level = 'info' | 'warn' | 'error';

function serializeError(err: unknown, depth = 0): unknown {
  if (err === null || err === undefined) return err;
  if (typeof err !== 'object') return { message: String(err) };
  const e = err as Record<string, unknown>;
  const out: Record<string, unknown> = {
    name: e.name,
    message: e.message,
    code: e.code,
    details: e.details,
    hint: e.hint,
    stack: err instanceof Error ? err.stack : undefined,
  };
  const nested = e.originalError ?? e.cause;
  if (nested !== undefined && depth < 3) out.cause = serializeError(nested, depth + 1);
  return out;
}

function emit(level: Level, msg: string, fields: Record<string, unknown> = {}): void {
  const { err, ...rest } = fields;
  const line = JSON.stringify({
    level,
    time: new Date().toISOString(),
    msg,
    ...rest,
    ...(err !== undefined ? { err: serializeError(err) } : {}),
  });
  (level === 'error' ? process.stderr : process.stdout).write(`${line}\n`);
}

export const logger = {
  info: (msg: string, fields?: Record<string, unknown>) => emit('info', msg, fields),
  warn: (msg: string, fields?: Record<string, unknown>) => emit('warn', msg, fields),
  error: (msg: string, fields?: Record<string, unknown>) => emit('error', msg, fields),
};

// ---------------------------------------------------------------------------
// Environment schema
// ---------------------------------------------------------------------------
const int = (def: number, min: number, max: number) =>
  z.coerce.number().int().min(min).max(max).default(def);

const bool = (def: boolean) =>
  z
    .enum(['true', 'false'])
    .default(def ? 'true' : 'false')
    .transform((v) => v === 'true');

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: int(3001, 1, 65535),
  SUPABASE_URL: z.string().url(),
  SUPABASE_ANON_KEY: z.string().min(1),
  REDIS_URL: z.string().url().optional(),
  CORS_ALLOWED_ORIGINS: z.string().optional(),
  TRUST_PROXY: int(0, 0, 10),
  BODY_LIMIT: z
    .string()
    .regex(/^\d+(kb|mb)$/i, 'must look like 512kb or 2mb')
    .default('2mb'),
  BULK_MAX_DOCUMENTS: int(500, 1, 1000),
  RATE_LIMIT_WINDOW_MS: int(60_000, 1_000, 3_600_000),
  RATE_LIMIT_IP_MAX: int(300, 1, 1_000_000),
  RATE_LIMIT_USER_MAX: int(120, 1, 1_000_000),
  RATE_LIMIT_BULK_MAX: int(10, 1, 1_000_000),
  RATE_LIMIT_FAIL_OPEN: bool(true),
  SHUTDOWN_TIMEOUT_MS: int(15_000, 1_000, 120_000),
});

/** Treat empty strings as unset so `FOO=` in a .env file behaves like no FOO. */
function readEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && v.trim() !== '') out[k] = v.trim();
  }
  return out;
}

/** Rejects the service-role / secret key: this API must only ever hold a public key. */
function looksLikeSecretKey(key: string): boolean {
  if (key.startsWith('sb_secret_')) return true;
  const payload = key.split('.')[1];
  if (!payload) return false;
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { role?: unknown };
    return claims.role === 'service_role';
  } catch {
    return false;
  }
}

function parseOrigins(raw: string, problems: string[]): string[] {
  const origins: string[] = [];
  for (const entry of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
    if (entry === '*') {
      problems.push('CORS_ALLOWED_ORIGINS: wildcard "*" is not allowed; list exact origins');
      continue;
    }
    try {
      if (new URL(entry).origin !== entry) throw new Error('not an origin');
      origins.push(entry);
    } catch {
      problems.push(`CORS_ALLOWED_ORIGINS: "${entry}" must be an exact origin like https://app.example.com (no path or trailing slash)`);
    }
  }
  return origins;
}

function loadConfig() {
  const parsed = EnvSchema.safeParse(readEnv());
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  - ${i.path.map(String).join('.')}: ${i.message}`);
    throw new Error(`Invalid environment configuration:\n${lines.join('\n')}`);
  }
  const env = parsed.data;
  const isProduction = env.NODE_ENV === 'production';
  const problems: string[] = [];

  if (looksLikeSecretKey(env.SUPABASE_ANON_KEY)) {
    problems.push('SUPABASE_ANON_KEY: looks like a service-role/secret key; use the anon/publishable key');
  }
  if (isProduction && new URL(env.SUPABASE_URL).protocol !== 'https:') {
    problems.push('SUPABASE_URL: must be https in production');
  }
  if (isProduction && !env.REDIS_URL) {
    problems.push('REDIS_URL: required in production');
  }
  if (env.REDIS_URL && !/^rediss?:\/\//.test(env.REDIS_URL)) {
    problems.push('REDIS_URL: must start with redis:// or rediss://');
  }

  const rawOrigins =
    env.CORS_ALLOWED_ORIGINS ?? (isProduction ? '' : 'http://localhost:3000,http://localhost:5173');
  const corsOrigins = parseOrigins(rawOrigins, problems);

  if (problems.length > 0) {
    throw new Error(`Invalid environment configuration:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
  }

  return Object.freeze({
    env: env.NODE_ENV,
    isProduction,
    port: env.PORT,
    supabase: Object.freeze({ url: env.SUPABASE_URL, anonKey: env.SUPABASE_ANON_KEY }),
    redisUrl: env.REDIS_URL ?? 'redis://127.0.0.1:6379',
    corsOrigins: Object.freeze(corsOrigins),
    trustProxy: env.TRUST_PROXY,
    bodyLimit: env.BODY_LIMIT,
    bulkMaxDocuments: env.BULK_MAX_DOCUMENTS,
    rateLimit: Object.freeze({
      windowMs: env.RATE_LIMIT_WINDOW_MS,
      ipMax: env.RATE_LIMIT_IP_MAX,
      userMax: env.RATE_LIMIT_USER_MAX,
      bulkMax: env.RATE_LIMIT_BULK_MAX,
      failOpen: env.RATE_LIMIT_FAIL_OPEN,
    }),
    shutdownTimeoutMs: env.SHUTDOWN_TIMEOUT_MS,
  });
}

export const config = loadConfig();
export type AppConfig = typeof config;
