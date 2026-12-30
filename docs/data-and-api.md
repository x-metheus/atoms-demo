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

- `beginChatTurn`, `claimRepairSlot`, and `createRestoreProposal` serialize per-visitor state transitions using PostgreSQL `pg_advisory_xact_lock`, reclaim expired inflight turns, and enforce single-inflight concurrency.
- `confirmCandidate` locks with `FOR UPDATE`, replays idempotently (hydrating confirmed `files`), uses `IS NOT DISTINCT FROM` optimistic locking (409 conflict rollback + stale pending cleanup), and validates materialized files on the server.
- `createRestoreProposal` stages `origin: "restore"` candidates that confirm through `/api/projects/$id/versions` and never allow model auto-repair (`RESTORE_NOT_REPAIRABLE`).
- Always strip internal `parts.execution` via `toPublicMessage` before sending messages to clients, and strip temporary source/prompt/diagnostic fields via `pruneExecutionOnTerminal`.

## Implemented API Routes (`src/routes/api/`)

- `GET /api/health`
- `GET /api/projects`, `POST /api/projects`
- `GET /api/projects/$id`
- `POST /api/projects/$id/versions`
- `POST /api/projects/$id/restore`
- `POST /api/chat`, `POST /api/chat/repair`, `POST /api/chat/cancel`
