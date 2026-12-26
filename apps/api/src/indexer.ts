import { pathToFileURL } from 'node:url';
import { Client, errors } from '@elastic/elasticsearch';
import { UnrecoverableError, type Job } from 'bullmq';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createEmbedder, EmbeddingError, type Embedder } from './embedding.js';
import {
  assertId, createWorkers, errorCode, log, requiredEnv, type IndexJob,
} from './queues.js';
import { getWorkerClient } from './worker-clients.js';

export interface Deps {
  es: Client;
  embedder: Embedder | null;
  index: string;
}

export function createElasticsearch(): Client {
  const apiKey = process.env.ELASTICSEARCH_API_KEY?.trim();
  return new Client({
    node: requiredEnv('ELASTICSEARCH_URL'),
    ...(apiKey ? { auth: { apiKey } } : {}),
    requestTimeout: 10_000,
    maxRetries: 2,
  });
}

export const indexName = () => process.env.ELASTICSEARCH_INDEX?.trim() || 'documents-v1';

/** Creates the index if absent, then refuses to run against an incompatible mapping. */
export async function ensureIndex({ es, embedder, index }: Deps): Promise<void> {
  if (!(await es.indices.exists({ index }))) {
    try {
      await es.indices.create({
        index,
        settings: {
          analysis: {
            char_filter: {
              delimiter_to_space: {
                type: 'mapping',
                mappings: ['_ =>  ', '- =>  ', '. =>  '],
              },
            },
            analyzer: {
              filename_text: {
                type: 'custom',
                char_filter: ['delimiter_to_space'],
                tokenizer: 'standard',
                filter: ['lowercase'],
              },
            },
          },
        },
        mappings: {
          dynamic: 'strict',
          _routing: { required: true },
          properties: {
            tenant_id: { type: 'keyword' },
            document_id: { type: 'keyword' },
            version: { type: 'long' },
            deleted: { type: 'boolean' },
            title: {
              type: 'text',
              analyzer: 'filename_text',
              fields: {
                exact: { type: 'keyword', ignore_above: 256 },
              },
            },
            filename: {
              type: 'text',
              fields: { exact: { type: 'keyword', ignore_above: 256 } },
            },
            has_file: { type: 'boolean' },
            mime_type: { type: 'keyword' },
            file_size_bytes: { type: 'long' },
            content: {
              type: 'text',
              analyzer: 'filename_text',
            },
            category_id: { type: 'keyword' },
            updated_at: { type: 'date' },
            embedding_model: { type: 'keyword' },
            ...(embedder
              ? { embedding: { type: 'dense_vector' as const, dims: embedder.dimensions, index: true, similarity: 'cosine' as const } }
              : {}),
          },
        },
      });
    } catch (error) {
      if (!errorCode(error).includes('resource_already_exists_exception')) throw error;
    }
  }
  await es.indices.putMapping({
    index,
    properties: {
      filename: { type: 'text', fields: { exact: { type: 'keyword', ignore_above: 256 } } },
      has_file: { type: 'boolean' },
      mime_type: { type: 'keyword' },
      file_size_bytes: { type: 'long' },
    },
  });
  const mappings = Object.values(await es.indices.getMapping({ index }));
  for (const { mappings: mapping } of mappings) {
    if (!mapping._routing?.required) throw new Error('index_must_require_routing');
    if (mapping.properties?.tenant_id?.type !== 'keyword') throw new Error('tenant_id_must_be_keyword');
    const field = mapping.properties?.embedding as { type?: string; dims?: number } | undefined;
    if (embedder && (field?.type !== 'dense_vector' || field.dims !== embedder.dimensions)) {
      throw new Error('index_vector_mapping_mismatch: reindex into a new ELASTICSEARCH_INDEX');
    }
  }
}

/** external_gte makes retries no-ops or identical rewrites, and rejects older versions. */
async function write(deps: Deps, tenantId: string, documentId: string, version: number, body: object) {
  try {
    await deps.es.index({
      index: deps.index,
      id: `${tenantId}:${documentId}`,
      routing: tenantId,
      version,
      version_type: 'external_gte',
      document: { tenant_id: tenantId, document_id: documentId, version, ...body },
    });
  } catch (error) {
    // 409 means a newer version is already indexed.
    if (error instanceof errors.ResponseError && error.meta.statusCode === 409) return;
    throw error;
  }
}

/**
 * Deletes by writing a content-free tombstone. A real Elasticsearch delete forgets
 * the version after index.gc_deletes (60s by default), letting a slow retry revive it.
 */
export function deleteDocument(deps: Deps, tenantId: string, documentId: string, version: number) {
  return write(deps, tenantId, documentId, version, { deleted: true });
}

/** Applies the current database state, never a snapshot carried by the job. */
export async function syncDocument(deps: Deps, admin: SupabaseClient, job: IndexJob): Promise<void> {
  const { tenantId, documentId, version: eventVersion } = job;
  const { data: row, error } = await admin
    .from('documents')
    .select('id,tenant_id,version,title,content,category_id,updated_at,metadata,mime_type,file_size_bytes,storage_path')
    .eq('tenant_id', tenantId)
    .eq('id', documentId)
    .maybeSingle();
  if (error) throw error;
  if (!row) return deleteDocument(deps, tenantId, documentId, eventVersion);

  const version = Number(row.version);
  if (!Number.isSafeInteger(version)) throw new UnrecoverableError('invalid_document_version');
  if (version < eventVersion) throw new Error('database_older_than_event');

  const text = `${row.title}\n\n${row.content}`;
  const vector = deps.embedder && text.trim()
    ? { embedding: await deps.embedder.embed(text), embedding_model: deps.embedder.model }
    : {};
  await write(deps, tenantId, documentId, version, {
    deleted: false,
    title: row.title,
    filename: typeof row.metadata?.filename === 'string' ? row.metadata.filename : row.title,
    content: row.content,
    category_id: row.category_id,
    updated_at: row.updated_at,
    has_file: Boolean(row.storage_path),
    ...(row.mime_type ? { mime_type: row.mime_type } : {}),
    ...(row.file_size_bytes !== null ? { file_size_bytes: row.file_size_bytes } : {}),
    ...vector,
  });
}

function isPermanent(error: unknown): boolean {
  if (error instanceof UnrecoverableError) return true;
  if (error instanceof EmbeddingError) return !error.retryable;
  return error instanceof errors.ResponseError && error.meta.statusCode === 400;
}

export function createProcessor(deps: Deps, admin: SupabaseClient) {
  return async (job: Pick<Job<IndexJob>, 'data' | 'attemptsMade' | 'opts'>): Promise<void> => {
    const data = job.data;
    try {
      try {
        assertId(data.tenantId, 'tenant_id');
        assertId(data.documentId, 'document_id');
        if (!Number.isSafeInteger(data.version) || data.version < 1) throw new Error('invalid_version');
        if (data.operation !== 'upsert' && data.operation !== 'delete') throw new Error('invalid_operation');
      } catch (error) {
        throw new UnrecoverableError((error as Error).message);
      }
      await syncDocument(deps, admin, data);
      const { error } = await admin.rpc('complete_outbox_events', { p_ids: [data.outboxId] });
      if (error) throw error;
    } catch (error) {
      const code = error instanceof UnrecoverableError || error instanceof EmbeddingError
        ? error.message : errorCode(error);
      const permanent = isPermanent(error);
      const maxAttempts = job.opts.attempts ?? 1;
      if (permanent || job.attemptsMade + 1 >= maxAttempts) {
        const { error: failError } = await admin.rpc('fail_outbox_event', {
          p_id: data.outboxId,
          p_error: code,
        });
        if (failError) log('outbox_failure_record_failed', { outboxId: data.outboxId, error: errorCode(failError) });
        if (permanent) throw new UnrecoverableError(code);
      }
      // BullMQ persists the message in Redis, so pass on only the safe code.
      throw new Error(code);
    }
  };
}

export type SearchMode = 'keyword' | 'vector' | 'hybrid';
export interface SearchRequest { query: string; mode?: SearchMode; limit?: number; categoryId?: string }
export interface SearchHit {
  documentId: string;
  title: string;
  version: number;
  categoryId: string | null;
  hasFile: boolean;
  updatedAt: string;
  score: number;
}
export interface SearchResult {
  hits: SearchHit[];
  mode: SearchMode;
  degraded?: 'embedding_unavailable' | 'embedding_not_configured';
}

export class SearchError extends Error {
  constructor(readonly code: string, readonly status: 400 | 503) {
    super(code);
    this.name = 'SearchError';
  }
}

interface Source {
  tenant_id: string;
  document_id: string;
  title: string;
  filename?: string;
  version: number;
  category_id: string | null;
  updated_at: string;
  has_file?: boolean;
  mime_type?: string;
  file_size_bytes?: number;
}

/**
 * `tenantId` MUST come from the authenticated session, never from the request body,
 * query string, or an unverified header. Callers cannot supply Elasticsearch filters.
 */
export async function search(deps: Deps, tenantId: string, request: SearchRequest): Promise<SearchResult> {
  assertId(tenantId, 'tenant_id');
  const query = typeof request.query === 'string' ? request.query.trim() : '';
  const mode = request.mode ?? 'keyword';
  const limit = request.limit ?? 10;
  if (!query || query.length > 1_000) throw new SearchError('invalid_query', 400);
  if (!['keyword', 'vector', 'hybrid'].includes(mode)) throw new SearchError('invalid_mode', 400);
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new SearchError('invalid_limit', 400);

  let vector: number[] | undefined;
  let degraded: SearchResult['degraded'];
  if (mode !== 'keyword') {
    if (!deps.embedder) {
      if (mode === 'vector') throw new SearchError('vector_search_not_configured', 503);
      degraded = 'embedding_not_configured';
    } else {
      try {
        vector = await deps.embedder.embed(query);
      } catch (error) {
        log('query_embedding_failed', { error: errorCode(error) });
        if (mode === 'vector') throw new SearchError('embedding_unavailable', 503);
        degraded = 'embedding_unavailable';
      }
    }
  }

  const filter = [
    { term: { tenant_id: tenantId } },
    { term: { deleted: false } },
    ...(request.categoryId ? [{ term: { category_id: request.categoryId } }] : []),
  ];
  const window = mode === 'hybrid' ? Math.max(50, limit * 4) : limit;
  const common = {
    index: deps.index,
    routing: tenantId,
    size: window,
    _source: ['tenant_id', 'document_id', 'title', 'filename', 'version', 'category_id', 'updated_at', 'has_file', 'mime_type', 'file_size_bytes'],
    allow_partial_search_results: false,
    timeout: '5s',
  };

  async function run(body: object): Promise<Source[]> {
    try {
      const response = await deps.es.search<Source>({ ...common, ...body });
      if (response.timed_out || response._shards.failed > 0) throw new Error('partial_results');
      return response.hits.hits.map((hit) => {
        // Defence in depth: fail closed if a foreign document ever comes back.
        if (hit._source?.tenant_id !== tenantId) throw new Error('tenant_isolation_violation');
        return hit._source;
      });
    } catch (error) {
      log('search_failed', { error: errorCode(error), reason: error instanceof errors.ElasticsearchClientError ? 'client' : (error as Error).message });
      throw new SearchError('search_unavailable', 503);
    }
  }

  const lists: Array<Promise<Source[]>> = [];
  if (mode !== 'vector') {
    lists.push(run({
      query: {
        bool: {
          filter,
          must: [
            {
              multi_match: {
                query,
                fields: ['title.exact^6', 'title^4', 'filename.exact^6', 'filename^4', 'content^1'],
                type: 'best_fields',
                fuzziness: 'AUTO',
              },
            },
          ],
          should: [
            { match_phrase: { title: { query, boost: 4 } } },
            { match_phrase: { filename: { query, boost: 4 } } },
            { match_phrase: { content: { query, boost: 2 } } },
          ],
        },
      },
    }));
  }
  if (vector) {
    lists.push(run({
      knn: {
        field: 'embedding',
        query_vector: vector,
        k: window,
        num_candidates: Math.min(10_000, window * 4),
        // Filter inside kNN, so it applies before the nearest neighbours are chosen.
        filter: [...filter, { term: { embedding_model: deps.embedder!.model } }],
      },
    }));
  }

  // Reciprocal rank fusion. BM25 and cosine scores are not directly comparable.
  const fused = new Map<string, SearchHit>();
  for (const list of await Promise.all(lists)) {
    list.forEach((source, rank) => {
      const hit = fused.get(source.document_id) ?? {
        documentId: source.document_id,
        title: source.title,
        version: source.version,
        categoryId: source.category_id,
        hasFile: Boolean(source.has_file),
        updatedAt: source.updated_at,
        score: 0,
      };
      hit.score += 1 / (60 + rank + 1);
      fused.set(source.document_id, hit);
    });
  }
  const hits = [...fused.values()]
    .sort((a, b) => b.score - a.score || a.documentId.localeCompare(b.documentId))
    .slice(0, limit);
  return { hits, mode, ...(degraded ? { degraded } : {}) };
}

async function main() {
  const admin = getWorkerClient();
  const deps: Deps = { es: createElasticsearch(), embedder: createEmbedder(), index: indexName() };
  await ensureIndex(deps);
  const workers = createWorkers(createProcessor(deps, admin));
  log('indexer_started', { embeddings: deps.embedder ? 'enabled' : 'disabled' });

  const shutdown = async () => {
    await workers.close();
    await deps.es.close();
  };
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    log('indexer_fatal', { error: errorCode(error), reason: (error as Error).message.slice(0, 120) });
    process.exit(1);
  });
}
