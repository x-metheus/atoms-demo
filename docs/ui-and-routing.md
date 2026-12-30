# UI & Routing

Authoritative modules: `src/routes/*`, `src/router.tsx`, `src/components/ui/*`, `src/styles.css`, `components.json`, `.mcp.json`.

## Routing

- TanStack Start file-based routes (`src/routes/`) + Nitro server handlers (`createFileRoute(...)({ server: { handlers } })`).
- Pages: `/` (home, recent projects, examples, board seed copy) and `/project/$id` (workspace with keep-mounted dual-frame preview, chat panel, code pane with component directory, version history restore). Both load visitor-scoped data via `createServerFn` (`getRequest` + `appendResponseHeader("Set-Cookie", ...)` + `Cache-Control: no-store`).
- Regenerate routes with `bun run generate-routes`; never hand-edit `src/routeTree.gen.ts`.

## UI Primitives (`src/components/ui/`)

- `shadcn` built on `@base-ui/react` (`style: "base-rhea"`, not Radix) with `lucide-react` icons, including first-class AI Elements primitives (`message-scroller`, `message`, `bubble`, `attachment`, `marker`, `trace`, `code-block`, `input-group`, `empty`, `spinner`, `toggle-group`, `popover`, `alert-dialog`).
- Load the `shadcn` skill before adding or styling primitives. Install components via the `shadcn` MCP or `bunx --bun shadcn@latest add <component>`—check the registry first and never hand-copy.

## Styling

- Tailwind CSS v4 via `@tailwindcss/vite` (`src/styles.css`).
- Biome enforces sorted Tailwind classes (`useTailwindSortedClasses: warn`) and import ordering (`organizeImports`).
