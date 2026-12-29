/// <reference types="vite/client" />
import { createClient } from '@supabase/supabase-js';

const env = import.meta.env;
const key = env.VITE_SUPABASE_PUBLISHABLE_KEY || env.VITE_SUPABASE_ANON_KEY;
if (!env.VITE_SUPABASE_URL || !key) {
  throw new Error('Set VITE_SUPABASE_URL and VITE_SUPABASE_PUBLISHABLE_KEY (or VITE_SUPABASE_ANON_KEY).');
}
export const supabase = createClient(env.VITE_SUPABASE_URL, key);

const BASE = (env.VITE_API_BASE_URL || env.VITE_API_URL || 'http://localhost:4000').replace(/\/$/, '');

export type Category = { id: string; name: string };
export type CategoryName = 'resume' | 'business_record' | 'general';
export type Mode = 'keyword' | 'semantic' | 'hybrid';
export type Membership = { role: 'owner' | 'admin' | 'editor' | 'viewer'; tenant: { id: string; name: string } };
export type NewDocument = {
  title: string;
  content: string;
  category_id: string | null;
  metadata: Record<string, unknown>;
  storage_path?: string | null;
  mime_type?: string | null;
  file_size?: number | null;
};
export type SavedDocument = NewDocument & { id: string; created_at?: string; updated_at: string };
export type DocumentSummary = {
  id: string;
  tenant_id: string;
  category_id: string | null;
  title: string;
  metadata?: Record<string, unknown> | null;
  storage_path?: string | null;
  mime_type?: string | null;
  file_size?: number | null;
  created_at: string;
  updated_at: string;
};
export type DocumentListResponse = {
  data: DocumentSummary[];
  total_count: number;
  total_size: number;
  pagination: { limit: number; offset: number; has_more: boolean };
};
export type DownloadResponse = {
  url: string;
  expires_in: number;
  mime_type: string | null;
  title: string;
};
export type SearchHit = {
  documentId: string;
  title: string;
  version: number;
  categoryId: string | null;
  updatedAt: string;
  score: number;
};
export type SearchResult = {
  hits: SearchHit[];
  mode: 'keyword' | 'vector' | 'hybrid';
  degraded?: 'embedding_unavailable' | 'embedding_not_configured';
};
export type UserProfile = {
  user_id: string;
  first_name?: string | null;
  last_name?: string | null;
  country?: string | null;
  company_name?: string | null;
  job_level?: string | null;
  functional_role?: string | null;
  description?: string | null;
  avatar_url?: string | null;
  website_url?: string | null;
  linkedin_url?: string | null;
  twitter_url?: string | null;
  storage_quota_bytes?: number;
};
export type StorageUsage = {
  used_bytes: number;
  quota_bytes: number;
  used_percent: number;
};

async function request<T>(
  path: string,
  body?: unknown,
  signal?: AbortSignal,
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE',
): Promise<T> {
  const { data, error } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (error || !token) throw new Error('Your session has ended. Sign in again.');
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${BASE}/api${path}`, {
    method: method ?? (body === undefined ? 'GET' : 'POST'),
    headers,
    signal,
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  if (res.ok && res.status === 204) {
    return undefined as T;
  }

  const json = await res.json().catch(() => null);
  if (!res.ok) {
    const detail = [
      json?.error?.message,
      json?.error,
      json?.message,
    ].find((value) => typeof value === 'string');
    throw new Error(detail || `Request failed (${res.status}).`);
  }
  if (!json) throw new Error('The server returned an unreadable response.');
  return json as T;
}

export const api = {
  tenants: () => request<{ tenants: Membership[] }>('/tenants'),
  createTenant: (name: string) => request<{ tenant: Membership['tenant'] }>('/tenants', { name }),
  profile: () => request<{ profile: UserProfile; storage: StorageUsage }>('/profile'),
  updateProfile: (updates: Partial<Omit<UserProfile, 'user_id' | 'storage_quota_bytes'>>) =>
    request<{ profile: UserProfile }>('/profile', updates, undefined, 'PATCH'),
  deleteProfile: () => request<void>('/profile', undefined, undefined, 'DELETE'),
  categories: (tenantId: string) =>
    request<{ data: Category[]; pagination: { limit: number; offset: number; has_more: boolean } }>(
      `/tenants/${encodeURIComponent(tenantId)}/categories`,
    ),
  createCategory: (tenantId: string, name: string) =>
    request<{ data: Category }>(`/tenants/${encodeURIComponent(tenantId)}/categories`, { name }),
  documents: (
    tenantId: string,
    p: {
      categoryId?: string;
      fileType?: string;
      minSize?: number;
      maxSize?: number;
      sort?: 'newest' | 'oldest';
      limit?: number;
      offset?: number;
    } = {},
  ) => {
    const query = new URLSearchParams();
    if (p.categoryId) query.set('category_id', p.categoryId);
    if (p.fileType) query.set('file_type', p.fileType);
    if (p.minSize !== undefined) query.set('min_size', String(p.minSize));
    if (p.maxSize !== undefined) query.set('max_size', String(p.maxSize));
    if (p.sort) query.set('sort', p.sort);
    if (p.limit !== undefined) query.set('limit', String(p.limit));
    if (p.offset !== undefined) query.set('offset', String(p.offset));
    const qs = query.toString();
    return request<DocumentListResponse>(
      `/tenants/${encodeURIComponent(tenantId)}/documents${qs ? `?${qs}` : ''}`,
    );
  },
  getDocument: (tenantId: string, documentId: string) =>
    request<{ data: SavedDocument }>(
      `/tenants/${encodeURIComponent(tenantId)}/documents/${encodeURIComponent(documentId)}`,
    ),
  downloadDocument: (tenantId: string, documentId: string) =>
    request<DownloadResponse>(
      `/tenants/${encodeURIComponent(tenantId)}/documents/${encodeURIComponent(documentId)}/download`,
    ),
  addDocument: (tenantId: string, document: NewDocument) =>
    request<{ data: SavedDocument }>(`/tenants/${encodeURIComponent(tenantId)}/documents`, document),
  addDocuments: (tenantId: string, documents: NewDocument[]) =>
    request<{ accepted: number }>(`/tenants/${encodeURIComponent(tenantId)}/documents/bulk`, { documents }),
  search: (
    p: { tenantId: string; q: string; mode: Mode; categoryId?: string; limit: number },
    signal?: AbortSignal,
  ) => {
    const query = new URLSearchParams({ q: p.q, mode: p.mode, limit: String(p.limit) });
    if (p.categoryId) query.set('category_id', p.categoryId);
    return request<{ data: SearchResult }>(
      `/tenants/${encodeURIComponent(p.tenantId)}/search?${query}`,
      undefined,
      signal,
    );
  },
};