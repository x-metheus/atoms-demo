# UI & Routing

Authoritative modules: `src/routes/*`, `src/router.tsx`, `src/components/ui/*`, `src/styles.css`, `components.json`, `.mcp.json`.

## Routing

- TanStack Start file-based routes (`src/routes/`) + Nitro server handlers (`createFileRoute(...)({ server: { handlers } })`).
- `/login` offers Better Auth email and password sign-up and sign-in through `/api/auth/$`. `sanitizeRedirectPath` preserves local paths and query strings and falls back to `/` for external URLs or login loops.
- The pathless `_authed` layout protects `/`, `/project/$id`, and `/preview/$id`. Its `beforeLoad` checks `getAuthState()` and redirects to `/login` with a return path when there is no authenticated user.
- The home page `/` shows editable examples and up to 20 of the signed-in user's recent projects. It only reads projects and shows an empty state when the list is empty. Each row opens the existing conversation. The **⋯** menu offers **预览应用** in a new tab for the latest saved version and **删除项目** with confirmation. Projects without a saved version show **生成后可预览** as a disabled action.
- The workspace `/project/$id` includes a keep-mounted dual-frame preview, chat panel, code pane with component directory, and version history restore. Narrow screens open on the conversation, with the preview available in the adjacent tab. Once a version is saved, **独立预览** opens `/preview/$id` in a new tab.
- `/preview/$id` shows the current saved app in a single full-viewport iframe. `?versionId=<uuid>` selects a saved version belonging to the same project. Missing, deleted, or other users' projects and unknown versions return 404. The loader omits chat, history and editor metadata.
- Each protected page loads data via `createServerFn` with `Cache-Control: no-store`, checks the session again from request headers, and passes `session.user.id` to the project service. See [Data Layer, Auth & API](data-and-api.md) for ownership and configuration.
- On HTTP 401 the workspace reports session expiry and calls `onUnauthorized` to return to `/login` with the project path.
- Regenerate routes with `bun run generate-routes`; never hand-edit `src/routeTree.gen.ts`.

## UI Primitives (`src/components/ui/`)

- `shadcn` built on `@base-ui/react` (`style: "base-rhea"`, not Radix) with `lucide-react` icons, including first-class AI Elements primitives (`message-scroller`, `message`, `bubble`, `attachment`, `marker`, `trace`, `code-block`, `input-group`, `empty`, `spinner`, `toggle-group`, `popover`, `alert-dialog`).
- Load the `shadcn` skill before adding or styling primitives. Install components via the `shadcn` MCP or `bunx --bun shadcn@latest add <component>`—check the registry first and never hand-copy.

## Styling

- Tailwind CSS v4 via `@tailwindcss/vite` (`src/styles.css`).
- Biome enforces sorted Tailwind classes (`useTailwindSortedClasses: warn`) and import ordering (`organizeImports`).
