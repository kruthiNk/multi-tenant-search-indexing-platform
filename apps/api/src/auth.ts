/**
 * apps/api/src/auth.ts
 *
 * Authentication and tenant authorisation middleware.
 *
 *   requireAuth          validates the bearer token with Supabase Auth and attaches
 *                        req.auth, including a Supabase client bound to the user's JWT.
 *   requireTenantMember  validates :tenantId from the URL and proves, through the
 *                        user's own RLS-scoped client, that the caller is a member.
 *
 * A tenant id is never trusted just because the client sent it.
 */
import type { Request, RequestHandler } from 'express';
import { isAuthRetryableFetchError } from '@supabase/supabase-js';
import { authClient, createUserClient } from './clients.js';
import { DB } from './config.js';
import {
  asyncHandler,
  HttpError,
  parse,
  TenantParamsSchema,
  unwrap,
  type AuthContext,
} from './types.js';

const BEARER = /^Bearer\s+(\S+)$/i;
// Three base64url segments. Rejecting junk here avoids a network round-trip to Supabase.
const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/;
const MAX_TOKEN_LENGTH = 8192;

function unauthorized(code: string, message: string): HttpError {
  return new HttpError(401, code, message, {
    headers: { 'WWW-Authenticate': `Bearer realm="api", error="${code}"` },
  });
}

export const requireAuth: RequestHandler = asyncHandler(async (req, _res, next) => {
  const header = req.get('authorization');
  if (!header) throw unauthorized('missing_token', 'Missing bearer token.');

  const token = BEARER.exec(header)?.[1];
  if (!token || token.length > MAX_TOKEN_LENGTH || !JWT_SHAPE.test(token)) {
    throw unauthorized('invalid_token', 'Malformed bearer token.');
  }

  // Authoritative check against Supabase Auth: signature, expiry, and that the
  // user/session still exists. A service-role or anon key is not a user token
  // and is rejected here (it has no `sub`).
  const { data, error } = await authClient.auth.getUser(token);

  if (error) {
    if (isAuthRetryableFetchError(error) || (typeof error.status === 'number' && error.status >= 500)) {
      throw new HttpError(503, 'auth_unavailable', 'Authentication service is temporarily unavailable.', {
        originalError: error,
        headers: { 'Retry-After': '5' },
      });
    }
    throw unauthorized('invalid_token', 'Invalid or expired token.');
  }
  if (!data.user) throw unauthorized('invalid_token', 'Invalid or expired token.');

  req.auth = {
    userId: data.user.id,
    email: data.user.email ?? null,
    accessToken: token,
    db: createUserClient(token),
  };
  next();
});

/** For handlers that run after requireAuth. */
export function getAuth(req: Request): AuthContext {
  if (!req.auth) throw unauthorized('missing_token', 'Authentication required.');
  return req.auth;
}

/** For handlers that run after requireTenantMember. */
export function getTenantContext(req: Request): { auth: AuthContext; tenantId: string } {
  const auth = getAuth(req);
  if (!auth.tenant) {
    // Programmer error: a tenant route was mounted without requireTenantMember.
    throw new HttpError(500, 'internal_error', 'An unexpected error occurred.');
  }
  return { auth, tenantId: auth.tenant.id };
}

export const requireTenantMember: RequestHandler = asyncHandler(async (req, _res, next) => {
  const auth = getAuth(req);
  const { tenantId } = parse(TenantParamsSchema, req.params, 'params');

  // Runs as the user, so RLS on the membership table applies too: a caller can
  // only ever see their own membership rows.
  const membership = unwrap(
    await auth.db
      .from(DB.tables.members)
      .select('role')
      .eq('tenant_id', tenantId)
      .eq('user_id', auth.userId)
      .maybeSingle(),
  );

  if (!membership) {
    throw new HttpError(403, 'not_a_tenant_member', 'You are not a member of this tenant.');
  }

  auth.tenant = { id: tenantId, role: String((membership as { role?: unknown }).role ?? '') };
  next();
});
