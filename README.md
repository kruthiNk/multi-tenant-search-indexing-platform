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

1. Copy `apps/api/.env.example` to `apps/api/.env` and set Supabase URL, anon key, service-role key, and JWT secret. Copy `apps/web/.env.example` to `apps/web/.env` and set the public Supabase URL and anon key.
2. Start local infrastructure: `docker compose up -d`.
3. Apply `supabase/migrations/0001_platform.sql` to your Supabase project using the Supabase CLI or SQL editor.
4. Install and start: `npm install` then `npm run dev`.
5. Create an account and tenant from the UI. Documents are created in the tenant selected by the authenticated user.

The API uses the service-role key only for outbox relay/worker operations. User-facing document operations use the user's access token and are protected by database RLS. Never expose the service-role key to the browser. When configured, the embedding provider receives document text and search queries; review its data-handling terms before sending sensitive content.

## Environment

See the `.env.example` files. Semantic search and vector indexing require an OpenAI-compatible embedding endpoint, API key, and model. The default vector dimensions are 1536; configure the model and dimensions together before indexing data.

## API

- `POST /api/tenants` — create a tenant and make the caller its owner.
- `GET /api/tenants` — list caller's tenant memberships.
- `GET /api/categories` — available document categories.
- `POST /api/documents` — create a document and enqueue an interactive index event.
- `POST /api/documents/bulk` — create up to 500 documents and enqueue a background import.
- `GET /api/search` — keyword, semantic, or hybrid search, scoped to a tenant.
- `GET /api/health` — API health.

All tenant IDs are checked against the caller's membership. Search filters are assembled server-side and cannot be removed by clients.

## Development status

This repository is an initial vertical slice, not a production deployment template. Before production, configure Supabase email verification and redirect URLs, TLS, secret management, backups, observability, Elasticsearch authentication/network isolation, and per-tenant capacity limits. Add an embedding provider and evaluate retrieval quality with representative data.
