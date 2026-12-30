# Preview Runtime & Compiler

Authoritative modules: `src/preview/*`, `src/types/preview.ts`, `vite.preview.config.ts`, `vite.config.ts`.

## Invariants

- **Shared pure instrumentation**: `src/preview/instrument.ts` runs in both the browser Oxc WASM worker and Node server validation (`src/editor/validation.ts`). Keep it pure and DOM-free.
- **Generated runtime bundle**: After editing `src/preview/runtime.ts` or `src/preview/inspector.ts`, rebuild `src/preview/generated/preview-runtime.iife.js` via `bun run build:preview`. Never hand-edit the generated file.
- **CSP & sandbox isolation**: `src/preview/bridge.ts` hashes the bundled runtime IIFE with SHA-256 for `script-src` and executes user code via an intra-frame Blob IIFE. Never interpolate user code into `srcDoc`.
- **Lifecycle & state persistence**: Frames transition `preparing -> candidate -> active -> disposed`.
  - Block `localStorage` (`app-state:<visitorScope>:<projectId>:<key>`) writes while `candidate` or `disposed`.
  - Complete `state-sync` / `sync-ack` before promoting `candidate` to `active`.
  - Emit `preview-ready` only after a non-empty post-commit animation frame.
- **DOM inspector (`src/preview/inspector.ts`)**: Capture-phase listeners promote inner hits (SVG/span) to ancestor `button[data-node]` / `a[data-node]`, suppress app handlers while active, and restore normal interaction on exit.

## Bundler Config (`vite.config.ts`)

Preserve these settings for Oxc WASM worker compatibility:

- `worker.format: "es"`
- `resolve.dedupe`: `["@emnapi/core", "@emnapi/runtime"]`
- `optimizeDeps.exclude`: `oxc-parser`, `oxc-transform`, `@oxc-parser/binding-wasm32-wasip1`, `@oxc-transform/binding-wasm32-wasip1`
