/**
 * apps/api/src/routes.ts
 *
 * Mounted at /api behind requireAuth + the per-user rate limit + the JSON parser
 * (see server.ts). Every query runs through req.auth.db, i.e. as the caller.
 *
 *   GET  /tenants                              tenants the caller belongs to
 *   POST /tenants                              create a tenant (via RPC)
 *   GET  /tenants/:tenantId/categories         list categories
 *   POST /tenants/:tenantId/categories         create a category
 *   POST /tenants/:tenantId/documents          create one document
 *   POST /tenants/:tenantId/documents/bulk     create many documents (via RPC)
 *   GET  /tenants/:tenantId/search?q=          search documents
 *
 * Schema assumptions (adjust names in config.ts DB; columns below in this file):
 *   tenants(id, name, ...)                 tenant_members(tenant_id, user_id, role)
 *   categories(id, tenant_id, name)
 *   documents(id, tenant_id, category_id, title, content, metadata, created_at)
 *   RPC create_tenant(p_name, p_slug)               -> tenant row, caller becomes owner
 *   RPC bulk_insert_documents(p_tenant_id, p_documents jsonb)
 * Document ownership and tenant isolation are enforced by database defaults,
 * column grants, and RLS.
 */
import { Router, type Request, type RequestHandler, type Response } from 'express';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { getAuth, getTenantContext, requireTenantMember } from './auth.js';
import { DB } from './config.js';
import { search as searchIndex, SearchError, type Deps as SearchDeps } from './indexer.js';
import {
  asyncHandler,
  BulkCreateDocumentsBodySchema,
  CreateCategoryBodySchema,
  CreateDocumentBodySchema,
  CreateFileDocumentBodySchema,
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
  // Chunked to keep the request URL short for large bulk payloads.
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

  // An RPC (not a bare INSERT) so tenant + owner membership are created atomically
  // and RLS bootstrapping problems cannot leave an orphaned tenant.
  const result = unwrap(await auth.db.rpc(DB.rpc.createTenant, { p_name: name, p_slug: null }));
  const tenant = Array.isArray(result) ? result[0] : result;
  if (!tenant) throw new HttpError(500, 'internal_error', 'An unexpected error occurred.');

  res.status(201).json({ tenant });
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
      .range(offset, offset + limit), // limit + 1 rows, to compute has_more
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

async function createDocument(req: Request, res: Response): Promise<void> {
  const { auth, tenantId } = getTenantContext(req);
  const body = parse(CreateDocumentBodySchema, req.body, 'body');

  if (body.category_id) await assertCategoriesInTenant(auth.db, tenantId, [body.category_id]);

  const row = unwrap(
    await auth.db
      .from(DB.tables.documents)
      .insert({ tenant_id: tenantId, ...body })
      .select()
      .single(),
  );
  res.status(201).json({ data: row });
}

const allowedFileTypes: Record<string, string> = {
  '.txt': 'text/plain',
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.csv': 'text/csv',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
};

function validateStoragePath(path: string, tenantId: string, documentId: string): void {
  const prefix = `${tenantId}/${documentId}/`;
  const filename = path.startsWith(prefix) ? path.slice(prefix.length) : '';
  if (!filename || filename.includes('/') || filename.includes('\\') || filename === '.' || filename === '..') {
    throw new HttpError(400, 'invalid_storage_path', 'Invalid document storage path.');
  }
  const extension = filename.slice(filename.lastIndexOf('.')).toLowerCase();
  if (!allowedFileTypes[extension]) {
    throw new HttpError(400, 'unsupported_file_type', 'This file type is not supported.');
  }
}

async function createFileDocument(req: Request, res: Response): Promise<void> {
  const { auth, tenantId } = getTenantContext(req);
  const body = parse(CreateFileDocumentBodySchema, req.body, 'body');
  validateStoragePath(body.storage_path, tenantId, body.id);
  const extension = body.storage_path.slice(body.storage_path.lastIndexOf('.')).toLowerCase();
  if (allowedFileTypes[extension] !== body.mime_type) {
    throw new HttpError(400, 'invalid_mime_type', 'The file extension and MIME type do not match.');
  }
  if (body.category_id) await assertCategoriesInTenant(auth.db, tenantId, [body.category_id]);

  const row = unwrap(
    await auth.db
      .from(DB.tables.documents)
      .insert({
        id: body.id,
        tenant_id: tenantId,
        title: body.title,
        content: '',
        category_id: body.category_id ?? null,
        metadata: body.metadata,
        mime_type: body.mime_type,
        file_size_bytes: body.file_size_bytes,
        storage_path: body.storage_path,
      })
      .select('id,title,category_id,mime_type,file_size_bytes,created_at,updated_at')
      .single(),
  );
  res.status(201).json({ data: row });
}

async function downloadDocument(req: Request, res: Response): Promise<void> {
  const { auth, tenantId } = getTenantContext(req);
  const id = parse(z.string().uuid(), req.params.id, 'params');
  const row = unwrap(
    await auth.db
      .from(DB.tables.documents)
      .select('storage_path')
      .eq('tenant_id', tenantId)
      .eq('id', id)
      .maybeSingle(),
  ) as { storage_path: string | null } | null;
  if (!row?.storage_path) throw new HttpError(404, 'file_not_found', 'This document has no stored file.');

  const { data, error } = await auth.db.storage
    .from('opusday-documents')
    .createSignedUrl(row.storage_path, 60);
  if (error || !data?.signedUrl) {
    throw new HttpError(503, 'download_unavailable', 'Could not create a temporary download link.', {
      originalError: error,
    });
  }
  res.json({ url: data.signedUrl, expires_in: 60 });
}

async function bulkCreateDocuments(req: Request, res: Response): Promise<void> {
  const { auth, tenantId } = getTenantContext(req);
  // The schema is strict and only whitelisted fields survive, so p_documents
  // can never carry a client-chosen tenant_id.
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

async function bulkCreateFileDocuments(req: Request, res: Response): Promise<void> {
  const { auth, tenantId } = getTenantContext(req);
  const { documents } = parse(
    z.object({ documents: z.array(CreateFileDocumentBodySchema).min(1).max(500) }).strict(),
    req.body,
    'body',
  );

  for (const document of documents) {
    validateStoragePath(document.storage_path, tenantId, document.id);
    const extension = document.storage_path.slice(document.storage_path.lastIndexOf('.')).toLowerCase();
    if (allowedFileTypes[extension] !== document.mime_type) {
      throw new HttpError(400, 'invalid_mime_type', 'A file extension and MIME type do not match.');
    }
  }
  const categoryIds = documents.flatMap((document) => document.category_id ? [document.category_id] : []);
  await assertCategoriesInTenant(auth.db, tenantId, categoryIds);

  const result = unwrap(
    await auth.db.rpc(DB.rpc.bulkCreateDocuments, {
      p_tenant_id: tenantId,
      p_documents: documents.map((document) => ({
        ...document,
        content: '',
      })),
    }),
  );
  res.status(202).json({ accepted: Array.isArray(result) ? result.length : 0 });
}

async function searchDocuments(req: Request, res: Response, searchDeps: SearchDeps): Promise<void> {
  const { auth, tenantId } = getTenantContext(req);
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

  // Everything below is scoped to one tenant; membership is verified once, here.
  const tenant = Router({ mergeParams: true });
  tenant.use(requireTenantMember);
  tenant.get('/categories', asyncHandler(listCategories));
  tenant.post('/categories', asyncHandler(createCategory));
  tenant.get('/documents/:id/download', asyncHandler(downloadDocument));
  tenant.post('/documents', asyncHandler(createDocument));
  tenant.post('/documents/upload', asyncHandler(createFileDocument));
  tenant.post('/documents/bulk', bulkLimiter, asyncHandler(bulkCreateDocuments));
  tenant.post('/documents/bulk-upload', bulkLimiter, asyncHandler(bulkCreateFileDocuments));
  tenant.get('/search', asyncHandler((req, res) => searchDocuments(req, res, searchDeps)));

  router.use('/tenants/:tenantId', tenant);
  return router;
}
