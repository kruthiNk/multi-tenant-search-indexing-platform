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
export type NewDocument = { title: string; content: string; category_id: string | null; metadata: Record<string, unknown> };
export type SavedDocument = NewDocument & { id: string; updated_at: string };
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

async function request<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const { data, error } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (error || !token) throw new Error('Your session has ended. Sign in again.');
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${BASE}/api${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers,
    signal,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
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
  categories: (tenantId: string) =>
    request<{ data: Category[]; pagination: { limit: number; offset: number; has_more: boolean } }>(
      `/tenants/${encodeURIComponent(tenantId)}/categories`,
    ),
  createCategory: (tenantId: string, name: string) =>
    request<{ data: Category }>(`/tenants/${encodeURIComponent(tenantId)}/categories`, { name }),
  addDocument: (tenantId: string, document: NewDocument) =>
    request<{ data: SavedDocument }>(`/tenants/${encodeURIComponent(tenantId)}/documents`, document),
  addDocuments: (tenantId: string, documents: NewDocument[]) =>
    request<{ accepted: number }>(`/tenants/${encodeURIComponent(tenantId)}/documents/bulk`, { documents }),
  search: (p: { tenantId: string; q: string; mode: Mode; categoryId?: string; limit: number }, signal: AbortSignal) => {
    const query = new URLSearchParams({ q: p.q, mode: p.mode, limit: String(p.limit) });
    if (p.categoryId) query.set('category_id', p.categoryId);
    return request<{ data: SearchResult }>(
      `/tenants/${encodeURIComponent(p.tenantId)}/search?${query}`,
      undefined,
      signal,
    );
  },
};
