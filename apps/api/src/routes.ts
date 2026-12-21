import { Router, type RequestHandler, type Response } from "express";
import { z } from "zod";
import { authenticated } from "./auth.js";
import { elastic } from "./clients.js";
import { config } from "./config.js";
import { embedText } from "./embedding.js";
import type { AuthenticatedRequest } from "./types.js";

export const api = Router();

function asyncRoute(
  handler: (req: AuthenticatedRequest, res: Response) => Promise<void>
): RequestHandler {
  return (req, res, next) => {
    void handler(req as AuthenticatedRequest, res).catch(next);
  };
}

const categories = ["resume", "business_record", "general"] as const;
const documentSchema = z.object({
  title: z.string().trim().min(1).max(300),
  content: z.string().trim().min(1).max(100_000),
  category: z.enum(categories),
  metadata: z.record(z.string(), z.unknown()).default({})
});
const tenantIdSchema = z.string().uuid();

function sendDatabaseError(res: import("express").Response, error: { code?: string; message: string }) {
  if (error.code === "42501") {
    res.status(403).json({ error: "Not authorized for this tenant" });
    return;
  }
  console.error("Database request failed", error.message);
  res.status(500).json({ error: "Database request failed" });
}

api.get("/categories", (_req, res) => {
  res.json({ categories });
});

api.get("/tenants", asyncRoute(async (req, res) => {
  const { supabase } = authenticated(req);
  const { data, error } = await supabase
    .from("tenant_members")
    .select("role,tenant:tenants(id,name,created_at)")
    .order("created_at", { referencedTable: "tenants", ascending: true });
  if (error) return sendDatabaseError(res, error);
  res.json({ tenants: data });
}));

api.post("/tenants", asyncRoute(async (req, res) => {
  const { supabase } = authenticated(req);
  const parsed = z.object({ name: z.string().trim().min(2).max(120) }).safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Tenant name must be 2–120 characters" });
    return;
  }

  const { data, error } = await supabase.rpc("create_tenant", {
    tenant_name: parsed.data.name
  });
  if (error) return sendDatabaseError(res, error);
  res.status(201).json({ tenant: data });
}));

api.post("/documents", asyncRoute(async (req, res) => {
  const { supabase } = authenticated(req);
  const parsed = z.object({
    tenantId: tenantIdSchema,
    document: documentSchema
  }).safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid document or tenant ID", details: parsed.error.flatten() });
    return;
  }

  const { data, error } = await supabase
    .from("documents")
    .insert({
      tenant_id: parsed.data.tenantId,
      ...parsed.data.document
    })
    .select("id,tenant_id,title,content,category,metadata,updated_at")
    .single();
  if (error) return sendDatabaseError(res, error);
  res.status(201).json({ document: data });
}));

api.post("/documents/bulk", asyncRoute(async (req, res) => {
  const { supabase } = authenticated(req);
  const parsed = z.object({
    tenantId: tenantIdSchema,
    documents: z.array(documentSchema).min(1).max(500)
  }).safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid import; submit 1–500 valid documents", details: parsed.error.flatten() });
    return;
  }

  const { data, error } = await supabase.rpc("bulk_insert_documents", {
    target_tenant: parsed.data.tenantId,
    input_documents: parsed.data.documents
  });
  if (error) return sendDatabaseError(res, error);
  res.status(202).json({ accepted: data ?? 0 });
}));

api.get("/search", asyncRoute(async (req, res) => {
  const { supabase } = authenticated(req);
  const parsed = z.object({
    tenantId: tenantIdSchema,
    q: z.string().trim().min(1).max(500),
    category: z.enum(categories).optional(),
    mode: z.enum(["keyword", "semantic", "hybrid"]).default("keyword"),
    limit: z.coerce.number().int().min(1).max(50).default(10)
  }).safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid search parameters", details: parsed.error.flatten() });
    return;
  }

  const { data: membership, error: membershipError } = await supabase
    .from("tenant_members")
    .select("tenant_id")
    .eq("tenant_id", parsed.data.tenantId)
    .maybeSingle();
  if (membershipError) return sendDatabaseError(res, membershipError);
  if (!membership) {
    res.status(403).json({ error: "Not authorized for this tenant" });
    return;
  }

  const filters = [
    { term: { tenant_id: parsed.data.tenantId } },
    ...(parsed.data.category ? [{ term: { category: parsed.data.category } }] : [])
  ];
  const size = parsed.data.limit;
  let keywordHits: Array<{ _source?: Record<string, unknown>; _score?: number | null; _id?: string }> = [];
  let vectorHits: Array<{ _source?: Record<string, unknown>; _score?: number | null; _id?: string }> = [];

  if (parsed.data.mode !== "semantic") {
    const result = await elastic.search<Record<string, unknown>>({
      index: config.ELASTICSEARCH_INDEX,
      routing: parsed.data.tenantId,
      _source: ["id", "title", "content", "category", "metadata", "updated_at"],
      size,
      query: {
        bool: {
          must: [{ multi_match: { query: parsed.data.q, fields: ["title^3", "content"] } }],
          filter: filters
        }
      }
    });
    keywordHits = result.hits.hits;
  }

  if (parsed.data.mode !== "keyword") {
    let vector: number[];
    try {
      vector = await embedText(parsed.data.q);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Embedding provider failed";
      res.status(503).json({ error: message });
      return;
    }
    const result = await elastic.search<Record<string, unknown>>({
      index: config.ELASTICSEARCH_INDEX,
      routing: parsed.data.tenantId,
      _source: ["id", "title", "content", "category", "metadata", "updated_at"],
      size,
      knn: {
        field: "embedding",
        query_vector: vector,
        k: size,
        num_candidates: Math.max(100, size * 10),
        filter: { bool: { filter: filters } }
      }
    });
    vectorHits = result.hits.hits;
  }

  const results = parsed.data.mode === "hybrid"
    ? reciprocalRankFusion(keywordHits, vectorHits, size)
    : (parsed.data.mode === "semantic" ? vectorHits : keywordHits).map((hit) => ({
        document: hit._source,
        score: hit._score ?? undefined
      }));
  res.json({ results });
}));

function reciprocalRankFusion(
  keywordHits: Array<{ _source?: Record<string, unknown>; _id?: string; _score?: number | null }>,
  vectorHits: Array<{ _source?: Record<string, unknown>; _id?: string; _score?: number | null }>,
  limit: number
) {
  const combined = new Map<string, { document?: Record<string, unknown>; score: number }>();
  const add = (hits: typeof keywordHits) => {
    hits.forEach((hit, rank) => {
      const id = hit._id ?? String(hit._source?.id ?? "");
      if (!id) return;
      const current = combined.get(id) ?? { document: hit._source, score: 0 };
      current.score += 1 / (60 + rank + 1);
      combined.set(id, current);
    });
  };
  add(keywordHits);
  add(vectorHits);
  return [...combined.values()].sort((a, b) => b.score - a.score).slice(0, limit);
}
