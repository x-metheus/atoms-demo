# Preview Runtime & Compiler

Authoritative modules: `src/preview/*`, `src/types/preview.ts`, `vite.preview.config.ts`, `vite.config.ts`.

## Invariants

- **Shared pure instrumentation**: `src/preview/instrument.ts` runs in both the browser Oxc WASM worker and Node server validation (`src/editor/validation.ts`). Keep it pure and DOM-free.
- **Generated runtime bundle**: After editing `src/preview/runtime.ts` or `src/preview/inspector.ts`, rebuild `src/preview/generated/preview-runtime.iife.js` via `bun run build:preview`. Never hand-edit the generated file.
- **CSP & sandbox isolation**: `src/preview/bridge.ts` hashes the bundled runtime IIFE with SHA-256 for `script-src` and executes user code via an intra-frame Blob IIFE. Never interpolate user code into `srcDoc`.
  - Both previews use `sandbox="allow-scripts allow-forms"` so React `onSubmit` handlers receive submit events. CSP `form-action 'none'` blocks form navigation and `connect-src 'none'` blocks network connections.
- The runtime injects `React` and `useAppState`. All compilation and validation paths reject top-level redeclarations of either name with `JSX_TRANSFORM`.
- **Lifecycle & state persistence**: Frames transition `preparing -> candidate -> active -> disposed`.
  - Block `localStorage` (`app-state:<projectId>:<key>`) writes while `candidate` or `disposed`.
  - Complete `state-sync` / `sync-ack` before promoting `candidate` to `active`.
  - Emit `preview-ready` only after a non-empty post-commit animation frame.
- **DOM inspector (`src/preview/inspector.ts`)**: Capture-phase listeners promote inner hits (SVG/span) to ancestor `button[data-node]` / `a[data-node]`, suppress app handlers while active, and restore normal interaction on exit.

## Standalone preview (`/preview/$id`)

- `src/preview/compile.server.ts` validates saved files and transforms `App.jsx` directly to classic React JSX output targeting ES2020. It never executes app code or adds inspector attributes. A process-local LRU cache holds up to 128 successful compilations by immutable version ID.
- `src/preview/standalone.ts` connects one sandboxed frame to the trusted runtime. On `port-ready` it mounts in `active` mode with the workspace’s `app-state:<projectId>:<key>` storage and automatic cross-tab sync. It skips the compiler worker and inspector controls. A retry after an error or an eight-second startup timeout creates a fresh frame and bridge.

## Bundler Config (`vite.config.ts`)

Preserve these settings for Oxc WASM worker compatibility:

- `worker.format: "es"`
- `resolve.dedupe`: `["@emnapi/core", "@emnapi/runtime"]`
- `optimizeDeps.exclude`: `oxc-parser`, `oxc-transform`, `@oxc-parser/binding-wasm32-wasip1`, `@oxc-transform/binding-wasm32-wasip1`
