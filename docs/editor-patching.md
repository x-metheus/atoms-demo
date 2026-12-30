# Surgical Editor & AST Validation

Authoritative modules: `src/editor/{selection.ts,patch.ts,validation.ts}`, `src/preview/instrument.ts`, `src/types/protocol.ts`.

## Selection (`src/editor/selection.ts`)

- Selections are bound by `sourceKey === currentVersionId` (`isSelectionStale`). Reject stale selections rather than guessing offsets.
- Require all-matching confirmation whenever `mapping.repeatedContext || domMatches > 1`; do not treat `domMatches === 1` alone as proof of a single non-repeated instance.

## Range Patching (`src/editor/patch.ts`)

- `patchRange` enforces `baseVersionId === currentVersionId`, valid UTF-16 `[start, end)` bounds, and exact `jsx.slice(start, end) === target.originalSource`.
- Deterministic style patches allow only `backgroundColor`, `color`, `borderRadius`, and `fontSize`.
- Prefix plus icons use idempotent marker `data-atoms-icon="plus"`.
- Patches must preserve critical attributes (`onClick`, `onSubmit`, `onChange`, `disabled`, `type`, `name`, `value`).

## Server Verification (`src/editor/validation.ts`)

- `validateAppFileSizes` & `validateFullAppFiles` enforce `MAX_APP_FILE_BYTES` (128 KiB UTF-8 per file and combined `App.jsx` + `styles.css`), Oxc JSX parse, and `validateAstConstraints` (no `import`/`export`/dynamic `import()`, no pre-existing `data-node`, no top-level `createRoot`/`ReactDOM.render`, single top-level `App`).
- `verifySelectionOnServer` rejects binding `root` (`App`) for component edits (`ROOT_COMPONENT_NOT_EDITABLE`).
- `verifyAndApplyComponentPatch` preserves the original function declaration header verbatim, splices only the validated function body, rejects banned host/network globals and `useAppState` contract mutations, and verifies everything outside `[start, end)` is unchanged.
- `materializeProposalFiles` in `src/db/versions.server.ts` re-runs `verifyAndApplyElementPatch` / `verifyAndApplyComponentPatch` on the server before committing a version.
- Browser candidate materialization uses pure `src/editor/candidate.ts` (`buildCandidateFiles`).
