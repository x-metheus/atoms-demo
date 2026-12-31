# Data Layer, Auth & API

Authoritative modules: `src/db/{schema.ts,client.server.ts,auth.server.ts,versions.server.ts}`, `src/routes/api/*`, `src/types/{project.ts,protocol.ts}`, `drizzle.config.ts`.

## Server & Schema Boundaries

- Keep DB, auth, and transaction modules suffixed `*.server.ts`.
- `src/db/schema.ts` defines `projects`, `versions`, and `messages` and re-exports the Better Auth tables `user`, `session`, `account`, and `verification` from `src/db/auth-schema.ts`.
- `projects.user_id` is a required foreign key to `user.id`. `projects_user_updated_idx` indexes each owner's projects by update time. Deleting a user cascades to their projects, versions, and messages.
- **Migration `0003` runs `TRUNCATE TABLE "projects" CASCADE`.** Back up any projects, versions, and messages you need before applying it.
- Generate migrations with `bun run db:generate` and apply with `bun run db:migrate` (uses `DATABASE_URL_UNPOOLED` from `.env.local`). Never hand-edit `drizzle/meta/`.
- Key unique constraints:
  - `messages_one_inflight_per_project_uidx`: at most one `assistant` row in `generating` or `repairing` per project.
  - `versions_project_request_uidx` and `messages_project_request_role_uidx`: idempotency keys per `(projectId, requestId)`.

## Sessions & Ownership (`src/db/auth.server.ts`)

- Better Auth handles email and password sign-up and sign-in through `/api/auth/$`. Sign-up starts a session. Set `BETTER_AUTH_SECRET` on the server and `BETTER_AUTH_URL` to the app origin (defaults to `http://localhost:3000`). Missing auth configuration returns 503.
- All `POST` and `DELETE` handlers enforce `assertSameOrigin(request)` first (403 on failure). Project and chat APIs call `requireApiSession(request)` before parsing input and return 401 `UNAUTHORIZED` without a session.
- Use `session.user.id` for `userId` in every project operation. Filter reads and writes by owner and exclude deleted projects. Requests for another user's project return 404, just like missing projects.

## Version Transactions & Redaction (`src/db/versions.server.ts`)

- `beginChatTurn`, `claimRepairSlot`, and `createRestoreProposal` serialize per-project state transitions using PostgreSQL `pg_advisory_xact_lock`, reclaim expired inflight turns, and enforce single-inflight concurrency per project (`PROJECT_BUSY`).
- `deleteProject` uses the same project lock and rejects active generation or repair with `PROJECT_BUSY`. It sets `projects.deleted_at` and retains the messages and versions.
- `confirmCandidate` locks with `FOR UPDATE`, replays idempotently (hydrating confirmed `files`), uses `IS NOT DISTINCT FROM` optimistic locking (409 conflict rollback + stale pending cleanup), and validates materialized files on the server.
- `createRestoreProposal` stages `origin: "restore"` candidates that confirm through `/api/projects/$id/versions` and never allow model auto-repair (`RESTORE_NOT_REPAIRABLE`).
- Always strip internal `parts.execution` via `toPublicMessage` before sending messages to clients, and strip temporary source/prompt/diagnostic fields via `pruneExecutionOnTerminal`.

## Implemented API Routes (`src/routes/api/`)

- `GET /api/health` (public)
- `GET /api/auth/$`, `POST /api/auth/$` (Better Auth)
- `GET /api/projects`, `POST /api/projects`
- `GET /api/projects/$id`, `DELETE /api/projects/$id` (204 on successful deletion)
- `POST /api/projects/$id/versions`
- `POST /api/projects/$id/restore`
- `POST /api/chat`, `POST /api/chat/repair`, `POST /api/chat/cancel`
