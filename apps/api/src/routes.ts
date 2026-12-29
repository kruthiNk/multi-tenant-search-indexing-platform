/**
 * apps/api/src/routes.ts
 *
 * Mounted at /api behind requireAuth + the per-user rate limit + the JSON parser
 * (see server.ts). Every query runs through req.auth.db, i.e. as the caller.
 *
 *   GET    /tenants                                           tenants the caller belongs to
 *   POST   /tenants                                           create a tenant (via RPC)
 *   GET    /profile                                           caller profile + storage usage
 *   PATCH  /profile                                           update caller profile
 *   DELETE /profile                                           delete caller profile
 *   GET    /tenants/:tenantId/categories                      list categories
 *   POST   /tenants/:tenantId/categories                      create a category
 *   GET    /tenants/:tenantId/documents                       list/filter documents
 *   GET    /tenants/:tenantId/documents/:documentId           fetch single document
 *   GET    /tenants/:tenantId/documents/:documentId/download  get signed download URL
 *   POST   /tenants/:tenantId/documents                       create one document
 *   POST   /tenants/:tenantId/documents/bulk                  create many documents (via RPC)
 *   GET    /tenants/:tenantId/search?q=                       search documents
 */
import { Router, type Request, type RequestHandler, type Response } from 'express';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getAuth, getTenantContext, requireTenantMember } from './auth.js';
import { DB } from './config.js';
import { search as searchIndex, SearchError, type Deps as SearchDeps } from './indexer.js';
import {
  asyncHandler,
  BulkCreateDocumentsBodySchema,
  CreateCategoryBodySchema,
  CreateDocumentBodySchema,
  CreateTenantBodySchema,
  HttpError,
  PaginationQuerySchema,
  parse,
  SearchQuerySchema,
  unwrap,
} from './types.js';

export interface RouterDeps {
  /** Stricter per-user limiter applied to the bulk endpoint. */
  bulkLimiter: RequestHandler;
  searchDeps: SearchDeps;
}

const DEFAULT_QUOTA_BYTES = 1024 * 1024 * 1024; // 1 GB default quota

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * Category ids are client-supplied. Confirm every one belongs to THIS tenant
 * before it is written, so a document can never point at another tenant's category.
 */
async function assertCategoriesInTenant(db: SupabaseClient, tenantId: string, ids: string[]): Promise<void> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return;

  const found = new Set<string>();
  const results = await Promise.all(
    chunk(unique, 100).map((part) =>
      db.from(DB.tables.categories).select('id').eq('tenant_id', tenantId).in('id', part),
    ),
  );
  for (const result of results) {
    for (const row of unwrap(result) as Array<{ id: string }>) found.add(row.id);
  }

  const missing = unique.filter((id) => !found.has(id));
  if (missing.length > 0) {
    throw new HttpError(400, 'invalid_category', 'One or more category_id values do not exist in this tenant.', {
      details: { category_ids: missing.slice(0, 20) },
    });
  }
}

function parseOptionalInt(value: unknown): number | undefined {
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------
async function listTenants(req: Request, res: Response): Promise<void> {
  const auth = getAuth(req);
  const rows = unwrap(
    await auth.db
      .from(DB.tables.members)
      .select(`role, tenant:${DB.tables.tenants}(*)`)
      .eq('user_id', auth.userId)
      .limit(200),
  ) as Array<{ role: string; tenant: Record<string, unknown> | Array<Record<string, unknown>> | null }>;

  const tenants = rows.flatMap((row) => {
    const tenant = Array.isArray(row.tenant) ? row.tenant[0] : row.tenant;
    return tenant ? [{ role: row.role, tenant }] : [];
  });
  res.json({ tenants });
}

async function createTenant(req: Request, res: Response): Promise<void> {
  const auth = getAuth(req);
  const { name } = parse(CreateTenantBodySchema, req.body, 'body');

  const result = unwrap(await auth.db.rpc(DB.rpc.createTenant, { p_name: name, p_slug: null }));
  const tenant = Array.isArray(result) ? result[0] : result;
  if (!tenant) throw new HttpError(500, 'internal_error', 'An unexpected error occurred.');

  res.status(201).json({ tenant });
}

async function getProfile(req: Request, res: Response): Promise<void> {
  const auth = getAuth(req);
  const profile = unwrap(
    await auth.db
      .from('user_profiles')
      .select('*')
      .eq('user_id', auth.userId)
      .maybeSingle(),
  ) as Record<string, unknown> | null;

  const docRows = unwrap(
    await auth.db.from(DB.tables.documents).select('file_size, content'),
  ) as Array<{ file_size?: number | null; content?: string | null }>;

  const used_bytes = docRows.reduce((sum, row) => {
    if (typeof row.file_size === 'number' && row.file_size > 0) return sum + row.file_size;
    return sum + Buffer.byteLength(row.content ?? '', 'utf8');
  }, 0);

  const quota_bytes = Number(profile?.storage_quota_bytes) || DEFAULT_QUOTA_BYTES;
  const used_percent = Math.min(100, Number(((used_bytes / quota_bytes) * 100).toFixed(2)));

  res.json({
    profile: profile ?? { user_id: auth.userId },
    storage: { used_bytes, quota_bytes, used_percent },
  });
}

async function updateProfile(req: Request, res: Response): Promise<void> {
  const auth = getAuth(req);
  const allowedFields = [
    'first_name',
    'last_name',
    'country',
    'company_name',
    'job_level',
    'functional_role',
    'description',
    'avatar_url',
    'website_url',
    'linkedin_url',
    'twitter_url',
  ] as const;

  const updates: Record<string, string | null> = {
    updated_at: new Date().toISOString(),
  };
  const body = (req.body ?? {}) as Record<string, unknown>;
  for (const key of allowedFields) {
    if (key in body) {
      const val = body[key];
      updates[key] = typeof val === 'string' ? val.trim() : null;
    }
  }

  const data = unwrap(
    await auth.db
      .from('user_profiles')
      .upsert({ user_id: auth.userId, ...updates }, { onConflict: 'user_id' })
      .select('*')
      .single(),
  );
  res.json({ profile: data });
}

async function deleteProfile(req: Request, res: Response): Promise<void> {
  const auth = getAuth(req);

  unwrap(
    await auth.db
      .from('user_profiles')
      .delete()
      .eq('user_id', auth.userId),
  );

  res.status(204).send();
}

async function listCategories(req: Request, res: Response): Promise<void> {
  const { auth, tenantId } = getTenantContext(req);
  const { limit, offset } = parse(PaginationQuerySchema, req.query, 'query');

  const rows = unwrap(
    await auth.db
      .from(DB.tables.categories)
      .select('*')
      .eq('tenant_id', tenantId)
      .order('name', { ascending: true })
      .order('id', { ascending: true })
      .range(offset, offset + limit),
  ) as unknown[];

  res.json({
    data: rows.slice(0, limit),
    pagination: { limit, offset, has_more: rows.length > limit },
  });
}

async function createCategory(req: Request, res: Response): Promise<void> {
  const { auth, tenantId } = getTenantContext(req);
  const body = parse(CreateCategoryBodySchema, req.body, 'body');

  const row = unwrap(
    await auth.db
      .from(DB.tables.categories)
      .insert({ tenant_id: tenantId, ...body })
      .select()
      .single(),
  );
  res.status(201).json({ data: row });
}

async function listDocuments(req: Request, res: Response): Promise<void> {
  const { auth, tenantId } = getTenantContext(req);
  const { limit, offset } = parse(PaginationQuerySchema, req.query, 'query');
  const categoryId = typeof req.query.category_id === 'string' ? req.query.category_id.trim() : '';
  const fileType = typeof req.query.file_type === 'string' ? req.query.file_type.trim() : '';
  const minSize = parseOptionalInt(req.query.min_size);
  const maxSize = parseOptionalInt(req.query.max_size);
  const sort = req.query.sort === 'oldest' ? 'oldest' : 'newest';

  let query = auth.db
    .from(DB.tables.documents)
    .select(
      'id, tenant_id, category_id, title, metadata, storage_path, mime_type, file_size, created_at, updated_at',
      { count: 'exact' },
    )
    .eq('tenant_id', tenantId);

  if (categoryId && categoryId !== 'all') {
    query = query.eq('category_id', categoryId);
  }
  if (fileType) {
    query = query.ilike('mime_type', `%${fileType}%`);
  }
  if (minSize !== undefined) {
    query = query.gte('file_size', minSize);
  }
  if (maxSize !== undefined) {
    query = query.lte('file_size', maxSize);
  }

  const result = await query
    .order('created_at', { ascending: sort === 'oldest' })
    .range(offset, offset + limit - 1);

  const rows = unwrap(result) as Array<{ file_size?: number | null }>;
  const total_count = result.count ?? rows.length;
  const total_size = rows.reduce((sum, row) => sum + (Number(row.file_size) || 0), 0);

  res.json({
    data: rows,
    total_count,
    total_size,
    pagination: {
      limit,
      offset,
      has_more: offset + rows.length < total_count,
    },
  });
}

async function getDocument(req: Request, res: Response): Promise<void> {
  const { auth, tenantId } = getTenantContext(req);
  const documentId = req.params.documentId;

  const row = unwrap(
    await auth.db
      .from(DB.tables.documents)
      .select('*')
      .eq('tenant_id', tenantId)
      .eq('id', documentId)
      .maybeSingle(),
  );

  if (!row) {
    throw new HttpError(404, 'not_found', 'Document not found.');
  }

  res.json({ data: row });
}

async function downloadDocument(req: Request, res: Response): Promise<void> {
  const { auth, tenantId } = getTenantContext(req);
  const documentId = req.params.documentId;

  const row = unwrap(
    await auth.db
      .from(DB.tables.documents)
      .select('id, title, storage_path, mime_type')
      .eq('tenant_id', tenantId)
      .eq('id', documentId)
      .maybeSingle(),
  ) as { id: string; title: string; storage_path: string | null; mime_type: string | null } | null;

  if (!row) {
    throw new HttpError(404, 'not_found', 'Document not found.');
  }
  if (!row.storage_path) {
    throw new HttpError(404, 'no_file', 'This document does not have an attached file in storage.');
  }

  const expiresIn = 60;
  const { data: signed, error } = await auth.db.storage
    .from('documents')
    .createSignedUrl(row.storage_path, expiresIn);

  if (error || !signed?.signedUrl) {
    throw new HttpError(500, 'storage_error', error?.message ?? 'Could not create signed download URL.');
  }

  res.json({
    url: signed.signedUrl,
    expires_in: expiresIn,
    mime_type: row.mime_type,
    title: row.title,
  });
}

async function createDocument(req: Request, res: Response): Promise<void> {
  const { auth, tenantId } = getTenantContext(req);
  const body = parse(CreateDocumentBodySchema, req.body, 'body');

  if (body.category_id) await assertCategoriesInTenant(auth.db, tenantId, [body.category_id]);

  const row = unwrap(
    await auth.db
      .from(DB.tables.documents)
      .insert({ tenant_id: tenantId, owner_id: auth.userId, ...body })
      .select()
      .single(),
  );
  res.status(201).json({ data: row });
}

async function bulkCreateDocuments(req: Request, res: Response): Promise<void> {
  const { auth, tenantId } = getTenantContext(req);
  const { documents } = parse(BulkCreateDocumentsBodySchema, req.body, 'body');

  const categoryIds = documents.flatMap((d) => (d.category_id ? [d.category_id] : []));
  await assertCategoriesInTenant(auth.db, tenantId, categoryIds);

  const result = unwrap(
    await auth.db.rpc(DB.rpc.bulkCreateDocuments, {
      p_tenant_id: tenantId,
      p_documents: documents,
    }),
  );

  res.status(202).json({ accepted: Array.isArray(result) ? result.length : 0 });
}

async function searchDocuments(req: Request, res: Response, searchDeps: SearchDeps): Promise<void> {
  const { tenantId } = getTenantContext(req);
  const { q, category_id, limit, mode } = parse(SearchQuerySchema, req.query, 'query');
  try {
    const result = await searchIndex(searchDeps, tenantId, {
      query: q,
      mode: mode === 'semantic' ? 'vector' : mode,
      limit,
      categoryId: category_id,
    });
    res.json({ data: result });
  } catch (error) {
    if (error instanceof SearchError) {
      throw new HttpError(error.status, error.code, error.message);
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------
export function createV1Router({ bulkLimiter, searchDeps }: RouterDeps): Router {
  const router = Router();

  router.get('/tenants', asyncHandler(listTenants));
  router.post('/tenants', asyncHandler(createTenant));
  router.get('/profile', asyncHandler(getProfile));
  router.patch('/profile', asyncHandler(updateProfile));
  router.delete('/profile', asyncHandler(deleteProfile));

  // Everything below is scoped to one tenant; membership is verified once, here.
  const tenant = Router({ mergeParams: true });
  tenant.use(requireTenantMember);
  tenant.get('/categories', asyncHandler(listCategories));
  tenant.post('/categories', asyncHandler(createCategory));
  tenant.get('/documents', asyncHandler(listDocuments));
  tenant.get('/documents/:documentId', asyncHandler(getDocument));
  tenant.get('/documents/:documentId/download', asyncHandler(downloadDocument));
  tenant.post('/documents', asyncHandler(createDocument));
  tenant.post('/documents/bulk', bulkLimiter, asyncHandler(bulkCreateDocuments));
  tenant.get('/search', asyncHandler((req, res) => searchDocuments(req, res, searchDeps)));

  router.use('/tenants/:tenantId', tenant);
  return router;
}