# UI & Routing

Authoritative modules: `src/routes/*`, `src/router.tsx`, `src/components/ui/*`, `src/styles.css`, `components.json`, `.mcp.json`.

## Routing

- TanStack Start file-based routes (`src/routes/`) + Nitro server handlers (`createFileRoute(...)({ server: { handlers } })`).
- Regenerate routes with `bun run generate-routes`; never hand-edit `src/routeTree.gen.ts`.

## UI Primitives (`src/components/ui/`)

- `shadcn` built on `@base-ui/react` (`style: "base-rhea"`, not Radix) with `lucide-react` icons.
- Load the `shadcn` skill before adding or styling primitives. Install components via the `shadcn` MCP or `bunx shadcn@latest add <component>`—check the registry first and never hand-copy.

## Styling

- Tailwind CSS v4 via `@tailwindcss/vite` (`src/styles.css`).
- Biome enforces sorted Tailwind classes (`useTailwindSortedClasses: warn`) and import ordering (`organizeImports`).
