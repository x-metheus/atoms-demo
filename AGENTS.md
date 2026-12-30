# AGENTS.md

## Docs

Read the matching doc before changing that subsystem:

- `docs/preview-runtime.md`: editing `src/preview/*`, `vite.preview.config.ts`, or debugging preview compile, CSP, inspector, or state sync.
- `docs/editor-patching.md`: editing `src/editor/*` or wiring element/component surgical edits and server AST validation.
- `docs/data-and-api.md`: editing `src/db/*`, `src/routes/api/*`, Drizzle schema/migrations, visitor auth, or version commits.
- `docs/ui-and-routing.md`: editing `src/routes/*` pages/layouts or `src/components/*` (`shadcn` / `@base-ui/react`).

## Conversational Style

- Short, direct, technical prose; skip fluff and cheerful filler. Define unavoidable jargon first.
- Explain non-trivial designs as: problem, concrete example or short trace, then solution (separate necessity from optional complexity).
- When asked a question, answer it before editing files or running implementation commands.
- On user feedback or analysis, explicitly state agree/disagree before describing changes.

## Tooling & Commands

- `bun` only (`bun.lock`); never npm, pnpm, or yarn.
- After code changes (not docs), run `bun run check:write`, `bun run typecheck`, and `bun run check` with full output. Fix all errors and warnings directly—no `biome-ignore`, `@ts-ignore`, or `@ts-expect-error`.
- Do not run tests unless asked. When running tests, use `bun run test` (`node --test tests/*.test.mjs`), never `bun test` (tests rely on Node `registerHooks`).

## Code & Tests

- Read files in full before wide changes, uninspected edits, or audits; check sibling implementations and follow their pattern (state any deviation).
- Trust TypeScript inside typed boundaries; validate only at trust boundaries (HTTP/wire input, `postMessage`, user JSX/CSS, env vars, parsed JSON).
- Top-level imports only (no `await import()` or inline `import("pkg").Type`); inline single-use one-line helpers; check `node_modules` types instead of guessing.
- Never downgrade or remove code to fix stale dependency types (upgrade the dep); ask before removing intentional code; no backward-compatibility shims unless asked.
- Add tests only for new requirements or specific regressions; prefer extending an existing test with one representative input per equivalence class and the smallest scope that verifies the behavior.
- Keep this file lean: encode repeated failures in types, Biome, AST checks, or tests, then delete the prose rule.
