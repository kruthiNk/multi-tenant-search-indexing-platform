/**
 * apps/api/src/types.ts
 *
 * Shared types, request validation schemas, and the HTTP error model.
 * Schemas are strict: unknown keys are rejected, which means a client-supplied
 * `tenant_id` in a body or query string is a 400, never silently honoured.
 * The tenant always comes from the URL path and is membership-checked in auth.ts.
 */
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { config } from './config.js';

// ---------------------------------------------------------------------------
// Request context
// ---------------------------------------------------------------------------
export interface TenantContext {
  id: string;
  role: string;
}

export interface AuthContext {
  userId: string;
  email: string | null;
  /** The caller's access token. Never log it. */
  accessToken: string;
  /** Supabase client that acts AS the caller, so RLS applies to every query. */
  db: SupabaseClient;
  /** Set by requireTenantMember. */
  tenant?: TenantContext;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      id: string;
      auth?: AuthContext;
    }
  }
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------
export interface HttpErrorOptions {
  details?: unknown;
  originalError?: unknown;
  headers?: Record<string, string>;
}

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;
  readonly originalError?: unknown;
  readonly headers?: Record<string, string>;

  constructor(status: number, code: string, message: string, options: HttpErrorOptions = {}) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.details = options.details;
    this.originalError = options.originalError;
    this.headers = options.headers;
  }
}

export function errorBody(code: string, message: string, details: unknown, requestId: string | undefined) {
  return {
    error: {
      code,
      message,
      ...(details !== undefined ? { details } : {}),
      ...(requestId ? { request_id: requestId } : {}),
    },
  };
}

export interface DbError {
  message: string;
  code?: string;
  details?: string;
  hint?: string;
}

/**
 * Maps a PostgREST/Postgres error to a client-safe HttpError. Database messages
 * (constraint names, column values, hints) are never returned to the client;
 * they stay on `originalError` for server-side logging.
 */
export function fromDbError(error: DbError): HttpError {
  const originalError = error;
  switch (error.code) {
    case '42501': // insufficient_privilege, including RLS violations
      return new HttpError(403, 'forbidden', 'You do not have permission to perform this action.', { originalError });
    case 'PGRST301': // JWT invalid / expired
    case 'PGRST302': // anonymous access disabled
    case 'PGRST303': // JWT claims invalid
      return new HttpError(401, 'invalid_token', 'Invalid or expired token.', {
        originalError,
        headers: { 'WWW-Authenticate': 'Bearer realm="api", error="invalid_token"' },
      });
    case 'PGRST116': // single-row query matched zero rows
      return new HttpError(404, 'not_found', 'Resource not found.', { originalError });
    case '23505': // unique_violation
      return new HttpError(409, 'conflict', 'A resource with these values already exists.', { originalError });
    case '23503': // foreign_key_violation
      return new HttpError(400, 'invalid_reference', 'A referenced resource does not exist.', { originalError });
    case '23502': // not_null_violation
    case '23514': // check_violation
    case '22P02': // invalid_text_representation
    case '22001': // string_data_right_truncation
    case '22003': // numeric_value_out_of_range
    case '22007': // invalid_datetime_format
    case '22023': // invalid_parameter_value
      return new HttpError(400, 'invalid_data', 'The request contains data the database rejected.', { originalError });
    case 'P0001': // raise_exception from a function (e.g. the bulk RPC)
      return new HttpError(400, 'request_rejected', 'The request was rejected by validation rules.', { originalError });
    default:
      // supabase-js reports transport failures (fetch failed, DNS, timeouts) with an empty code.
      if (!error.code) {
        return new HttpError(503, 'database_unavailable', 'The database is temporarily unavailable.', {
          originalError,
          headers: { 'Retry-After': '5' },
        });
      }
      return new HttpError(500, 'database_error', 'An unexpected database error occurred.', { originalError });
  }
}

/** Unwraps a supabase-js result, throwing a mapped HttpError on failure. */
export function unwrap<T>(result: { data: T | null; error: DbError | null }): T {
  if (result.error) throw fromDbError(result.error);
  return result.data as T;
}

// ---------------------------------------------------------------------------
// Handler + validation helpers
// ---------------------------------------------------------------------------
/** Forwards rejected promises to the error middleware (needed on Express 4, harmless on 5). */
export function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>,
): RequestHandler {
  return (req, res, next) => {
    fn(req, res, next).catch(next);
  };
}

export function parse<S extends z.ZodType>(
  schema: S,
  input: unknown,
  where: 'body' | 'query' | 'params',
): z.output<S> {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new HttpError(400, `invalid_${where}`, `Invalid request ${where}.`, {
      details: result.error.issues.slice(0, 20).map((i) => ({
        path: i.path.map(String).join('.'),
        message: i.message,
      })),
    });
  }
  return result.data;
}

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------
const uuid = z.string().uuid();

export const TenantParamsSchema = z.object({ tenantId: uuid });

const limit = (def: number, max: number) => z.coerce.number().int().min(1).max(max).default(def);
const offset = z.coerce.number().int().min(0).max(10_000).default(0);

export const PaginationQuerySchema = z.object({ limit: limit(50, 100), offset }).strict();

export const CreateTenantBodySchema = z.object({ name: z.string().trim().min(1).max(100) }).strict();

export const CreateCategoryBodySchema = z
  .object({
    name: z.string().trim().min(1).max(100),
  })
  .strict();

export const CreateDocumentBodySchema = z
  .object({
    title: z.string().trim().min(1).max(500),
    content: z.string().max(200_000),
    category_id: uuid.nullable().optional(),
    storage_path: z.string().max(500).nullable().optional(),
    mime_type: z.string().max(200).nullable().optional(),
    file_size: z.number().int().nonnegative().nullable().optional(),
    metadata: z
      .record(z.string(), z.unknown())
      .refine((m) => JSON.stringify(m).length <= 16_384, 'metadata must be at most 16 KB when serialised')
      .optional(),
  })
  .strict();

export const CreateFileDocumentBodySchema = z
  .object({
    id: z.string().uuid(),
    title: z.string().trim().min(1).max(500),
    category_id: uuid.nullable().optional(),
    metadata: z
      .record(z.string(), z.unknown())
      .refine((m) => JSON.stringify(m).length <= 16_384, 'metadata must be at most 16 KB when serialised')
      .default({}),
    mime_type: z.enum([
      'text/plain',
      'text/csv',
      'application/pdf',
      'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'image/png',
      'image/jpeg',
    ]),
    file_size_bytes: z.number().int().positive().max(25 * 1024 * 1024),
    storage_path: z.string().min(1).max(1024),
  })
  .strict();

export const BulkCreateDocumentsBodySchema = z
  .object({
    documents: z.array(CreateDocumentBodySchema).min(1).max(config.bulkMaxDocuments),
  })
  .strict();

export const SearchQuerySchema = z
  .object({
    q: z.string().trim().min(1).max(200),
    category_id: uuid.optional(),
    mode: z.enum(['keyword', 'semantic', 'hybrid']).default('keyword'),
    limit: limit(20, 50),
  })
  .strict();

export type CreateDocumentBody = z.infer<typeof CreateDocumentBodySchema>;
