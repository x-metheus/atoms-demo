# Data Layer, Auth & API

Authoritative modules: `src/db/{schema.ts,client.server.ts,auth.server.ts,versions.server.ts}`, `src/routes/api/*`, `src/types/{project.ts,protocol.ts}`, `drizzle.config.ts`.

## Server & Schema Boundaries

- Keep DB, auth, and transaction modules suffixed `*.server.ts`.
- Authoritative schema is `src/db/schema.ts` (`projects`, `versions`, `messages`).
- Generate migrations with `bun run db:generate` and apply with `bun run db:migrate` (uses `DATABASE_URL_UNPOOLED` from `.env.local`). Never hand-edit `drizzle/meta/`.
- Key unique constraints:
  - `messages_one_inflight_per_project_uidx`: at most one `assistant` row in `generating` or `repairing` per project.
  - `versions_project_request_uidx` and `messages_project_request_role_uidx`: idempotency keys per `(projectId, requestId)`.

## Visitor Auth & Origin Checks (`src/db/auth.server.ts`)

- Anonymous visitors authenticate via HMAC-SHA256 signed `HttpOnly` cookie `atoms_vid` (`VISITOR_COOKIE_SECRET` is required in production/Vercel).
- Never expose raw `visitorId` to the browser; return derived `visitorScope` instead.
- All state-changing API handlers (`POST`) must enforce `assertSameOrigin(request)`.

## Version Transactions & Redaction (`src/db/versions.server.ts`)

- `confirmCandidate` locks with `FOR UPDATE`, replays idempotently, and uses `IS NOT DISTINCT FROM` optimistic locking (409 conflict rollback).
- Always strip internal `parts.execution` via `toPublicMessage` before sending messages to clients.

## Implemented API Routes (`src/routes/api/`)

- `GET /api/health`
- `GET /api/projects`, `POST /api/projects`
- `GET /api/projects/$id`
- `POST /api/projects/$id/versions`
