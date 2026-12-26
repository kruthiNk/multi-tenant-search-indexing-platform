# Multi-tenant Search and Indexing Platform

Starter monorepo for tenant-scoped document management with React, Express, Supabase Auth/PostgreSQL RLS, Redis/BullMQ, and Elasticsearch.

## Architecture

- Supabase Auth owns sign-up, sign-in, and access-token issuance. The API validates bearer tokens with Supabase and forwards the user's JWT to PostgREST so database access is evaluated by RLS.
- PostgreSQL is the source of truth. A trigger writes document changes to a transactional outbox.
- A relay moves outbox events into separate BullMQ queues: interactive writes have a reserved worker and bulk imports use a lower-priority worker pool.
- Elasticsearch stores keyword fields and optional embeddings. Every search query includes a server-derived tenant filter.
- Redis backs both BullMQ and distributed API rate limiting.

## Local setup

Requirements: Node.js 20+, npm, Docker, and a Supabase project.

1. Copy `apps/api/.env.example` to `apps/api/.env` and set the Supabase URL and public anon key. Copy `apps/api/.env.worker.example` to `apps/api/.env.worker` and set the service-role key for the isolated background worker processes only. Copy `apps/web/.env.example` to `apps/web/.env` and set the public Supabase URL and publishable/anon key.
2. Start local infrastructure: `docker compose up -d`.
3. Apply `supabase/migrations/0001_platform.sql`, `0002_indexing_lanes_and_default_categories.sql`, and `0003_document_file_storage.sql` to your Supabase project using the Supabase CLI or SQL editor, in order. Migration 0003 creates the private `opusday-documents` bucket and tenant-scoped Storage policies.
4. Install and start: `npm install` then `npm run dev`.
5. Create an account and tenant from the UI. Documents are created in the tenant selected by the authenticated user.

The HTTP API process uses only the public Supabase key; user-facing database operations use the user's access token and are protected by database RLS. Only the separate indexing worker and outbox relay processes use the service-role key to read source documents and call worker-only RPCs. Never expose the service-role key to the browser or API process environment. The browser accepts `VITE_SUPABASE_PUBLISHABLE_KEY` (or legacy `VITE_SUPABASE_ANON_KEY`). When configured, the embedding provider receives document text and search queries; review its data-handling terms before sending sensitive content.

## Environment

See the `.env.example` files. Semantic search and vector indexing require an OpenAI-compatible embedding endpoint, API key, and model. The default vector dimensions are 1536; configure the model and dimensions together before indexing data.

## API

- `POST /api/tenants` — create a tenant and make the caller its owner.
- `GET /api/tenants` — list caller's tenant memberships.
- `GET /api/tenants/:tenantId/categories` — list tenant categories.
- `POST /api/tenants/:tenantId/categories` — create a category (owner/admin).
- `POST /api/tenants/:tenantId/documents` — create a document and enqueue interactive indexing.
- `POST /api/tenants/:tenantId/documents/bulk` — create up to 500 documents per request and enqueue a bulk import.
- `POST /api/tenants/:tenantId/documents/upload` — register metadata for one file already uploaded to private Supabase Storage.
- `POST /api/tenants/:tenantId/documents/bulk-upload` — register up to 500 uploaded files and enqueue them in the bulk lane.
- `GET /api/tenants/:tenantId/documents/:id/download` — return a 60-second signed Storage URL after checking tenant-scoped document access.
- `GET /api/tenants/:tenantId/search?q=...&mode=keyword|semantic|hybrid&category_id=...` — Elasticsearch search. The category filter is optional.
- `GET /api/health` — API health.

Tenant creation seeds `resume`, `business_record`, and `general` categories. API user responses use the caller's Supabase JWT; worker processes use their separate `.env.worker` credentials to claim and complete outbox work.

All tenant IDs are checked against the caller's membership. Search filters are assembled server-side and cannot be removed by clients.

The browser uploads originals directly to the private Storage bucket using the user's Supabase JWT. Supported file types are TXT, PDF, DOC, DOCX, CSV, XLSX, PNG, and JPEG, up to 25 MiB each. Files are indexed by filename and metadata; this initial version does not extract document contents or perform OCR. Search results only show an open action for documents with stored files, and downloads use short-lived signed URLs.

## Development status

This repository is an initial vertical slice, not a production deployment template. Before production, configure Supabase email verification and redirect URLs, TLS, secret management, backups, observability, Elasticsearch authentication/network isolation, and per-tenant capacity limits. Add an embedding provider and evaluate retrieval quality with representative data.
