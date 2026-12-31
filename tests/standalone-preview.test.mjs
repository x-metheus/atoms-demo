import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { EventEmitter, getEventListeners, once } from "node:events"
import { readFileSync } from "node:fs"
import { createRequire, registerHooks } from "node:module"
import test from "node:test"
import {
  createVersionsService,
  VersionsServiceError,
} from "../src/db/versions.server.ts"
import { validateFullAppFiles } from "../src/editor/validation.ts"
import {
  compileStandaloneApp,
  createStandaloneCompiler,
} from "../src/preview/compile.server.ts"
import { STORAGE_UNSAVED_WARNING } from "../src/preview/storage.ts"

// Load the same Vite raw runtime bundle as the browser host.
const hooks = registerHooks({
  load(url, context, next) {
    if (!url.endsWith("?raw")) return next(url, context)
    const text = readFileSync(new URL(url), "utf8")
    return {
      shortCircuit: true,
      format: "module",
      source: `export default ${JSON.stringify(text)}`,
    }
  },
})
const { mountStandalonePreview } = createRequire(import.meta.url)(
  "../src/preview/standalone.ts"
)
hooks.deregister()

const USER_A = "user-a"
const files = {
  "App.jsx": "function App() { return <main>Application</main> }",
  "styles.css": "",
}

test("standalone compilation transforms the board without instrumentation or source maps", () => {
  const board = {
    "App.jsx": readFileSync(
      new URL("./fixtures/board/App.jsx", import.meta.url),
      "utf8"
    ),
    "styles.css": readFileSync(
      new URL("./fixtures/board/styles.css", import.meta.url),
      "utf8"
    ),
  }
  const key = randomUUID()
  const result = compileStandaloneApp(board, key)
  assert.equal(result.ok, true)
  assert.match(result.js, /React\.createElement/)
  assert.doesNotMatch(result.js, /data-node|sourceMappingURL/)
  assert.equal(result.css, board["styles.css"])
  assert.equal(compileStandaloneApp(files, key), result)

  const staticOnly = compileStandaloneApp({
    ...files,
    "App.jsx":
      'throw new Error("must never execute"); function App() { let x; x ??= 1; return <p>{x}</p> }',
  })
  assert.equal(staticOnly.ok, true)
  assert.doesNotMatch(staticOnly.js, /\?\?=/)
})

test("standalone cache promotes hits, evicts the least recent version and skips empty keys", () => {
  const compile = createStandaloneCompiler({ maxEntries: 2 })
  const a = compile(files, "a")
  const b = compile(files, "b")
  assert.equal(compile(files, "a"), a)
  compile(files, "c")
  assert.equal(compile(files, "a"), a)
  assert.notEqual(compile(files, "b"), b)
  for (const key of [undefined, "", "  "]) {
    assert.notEqual(compile(files, key), compile(files, key))
  }
})

test("standalone compiler accepts guarded localStorage access like the workspace", () => {
  const guarded = {
    ...files,
    "App.jsx": `function App() {
      try { window.localStorage.getItem("k") } catch {}
      return <main />
    }`,
  }
  assert.equal(validateFullAppFiles(guarded).ok, true)
  const result = compileStandaloneApp(guarded)
  assert.equal(result.ok, true)
  assert.match(result.js, /window\.localStorage\.getItem/)
  assert.doesNotMatch(result.js, /data-node/)
})

test("standalone compiler rejects invalid files without caching failures", () => {
  const badFiles = [
    { "App.jsx": "function App() { return <div> }" },
    { "App.jsx": `import React from 'react'; ${files["App.jsx"]}` },
    { "App.jsx": `export ${files["App.jsx"]}` },
    {
      "App.jsx": `function useAppState(key, initial) { return React.useState(initial) }\n${files["App.jsx"]}`,
    },
    { "App.jsx": `function Wrapper() { ${files["App.jsx"]} }` },
    { "App.jsx": "function App() { return <div data-node='a' /> }" },
    // Each file fits on its own. Together they exceed 128 KiB in UTF-8.
    { "styles.css": "界".repeat(43690) },
  ]
  for (const change of badFiles) {
    const invalid = { ...files, ...change }
    const validation = validateFullAppFiles(invalid)
    assert.equal(validation.ok, false)
    const id = randomUUID()
    assert.deepEqual(compileStandaloneApp(invalid, id), {
      ok: false,
      message: validation.diagnostic.message,
    })
    assert.equal(compileStandaloneApp(files, id).ok, true)
  }
})

function previewRepository() {
  const projectId = randomUUID()
  const createdAt = new Date().toISOString()
  const previous = {
    id: randomUUID(),
    projectId,
    parentId: null,
    requestId: randomUUID(),
    summary: "first",
    createdAt,
    files,
  }
  const current = {
    ...previous,
    id: randomUUID(),
    parentId: previous.id,
    requestId: randomUUID(),
    summary: "current",
  }
  const other = { ...previous, id: randomUUID(), projectId: randomUUID() }
  const project = {
    id: projectId,
    userId: USER_A,
    title: "Demo",
    currentVersionId: current.id,
    createdAt,
    updatedAt: createdAt,
  }
  const lookups = []
  const service = createVersionsService({
    repo: {
      async findProject(id, uid) {
        return id === project.id && uid === project.userId && !project.deletedAt
          ? project
          : null
      },
      async findVersionInProject(id, versionId) {
        lookups.push([id, versionId])
        return (
          [previous, current, other].find(
            (version) => version.id === versionId && version.projectId === id
          ) ?? null
        )
      },
      listMessages: () => assert.fail("preview loaded chat"),
      listVersionSummaries: () => assert.fail("preview loaded history"),
    },
  })
  return {
    project,
    projectId,
    current,
    previous,
    other,
    lookups,
    getPreview: service.getProjectPreview,
  }
}

test("project preview reads only the project and the requested or current version", async () => {
  const { project, projectId, current, previous, other, lookups, getPreview } =
    previewRepository()
  const { userId, ...summary } = project
  assert.equal(
    await getPreview({ userId: "user-b", projectId, versionId: current.id }),
    null
  )
  assert.deepEqual(await getPreview({ userId, projectId }), {
    project: summary,
    version: current,
  })
  assert.deepEqual(
    await getPreview({ userId, projectId, versionId: previous.id }),
    {
      project: summary,
      version: previous,
    }
  )
  await assert.rejects(
    getPreview({ userId, projectId, versionId: other.id }),
    (error) =>
      error instanceof VersionsServiceError &&
      error.statusCode === 404 &&
      error.code === "VERSION_NOT_FOUND"
  )
  assert.deepEqual(lookups, [
    [projectId, current.id],
    [projectId, previous.id],
    [projectId, other.id],
  ])
})

test("project preview distinguishes empty projects from missing and deleted projects", async () => {
  const { project, projectId, current, lookups, getPreview } =
    previewRepository()
  await assert.rejects(getPreview({ userId: USER_A, projectId: "invalid" }), {
    code: "INVALID_PROJECT_ID",
  })
  await assert.rejects(
    getPreview({ userId: USER_A, projectId, versionId: "invalid" }),
    {
      code: "INVALID_VERSION_ID",
    }
  )
  assert.equal(
    await getPreview({ userId: USER_A, projectId: randomUUID() }),
    null
  )
  project.currentVersionId = null
  const { userId, ...summary } = project
  assert.deepEqual(await getPreview({ userId, projectId, versionId: null }), {
    project: summary,
    version: null,
  })
  project.deletedAt = new Date()
  assert.equal(
    await getPreview({ userId, projectId, versionId: current.id }),
    null
  )
  assert.deepEqual(lookups, [])
})

function memoryStorage() {
  const values = new Map()
  return {
    get length() {
      return values.size
    },
    key: (index) => Array.from(values.keys())[index] ?? null,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
  }
}

function startPreview(t, localStorage) {
  const host = Object.assign(new EventTarget(), { localStorage })
  globalThis.window = host
  const events = new EventEmitter()
  const warnings = []
  const errors = []
  let port
  const contentWindow = {
    postMessage(_message, _origin, transfer) {
      port = transfer[0]
    },
  }
  const frame = mountStandalonePreview({
    projectId: "demo",
    js: "/* STANDALONE_JS */",
    css: "/* STANDALONE_CSS */",
    iframe: () => ({ contentWindow }),
    onWarning(warning) {
      warnings.push(warning)
      events.emit("warning", warning)
    },
    onReady: () => events.emit("ready"),
    onError(message) {
      errors.push(message)
      events.emit("failure", message)
    },
  })
  t.after(() => {
    frame.dispose()
    port?.close()
    delete globalThis.window
  })
  const { previewId } = frame
  const received = []
  function send(type, payload) {
    port.postMessage({ type, previewId, ...payload })
  }
  function next(target, event) {
    return once(target, event, { signal: AbortSignal.timeout(3000) }).then(
      ([value]) => value
    )
  }
  async function connect() {
    host.dispatchEvent(
      Object.assign(new Event("message"), {
        source: contentWindow,
        data: { type: "preview-boot", previewId },
      })
    )
    port.onmessage = ({ data }) => received.push(data.type)
    send("port-ready")
    return next(port, "message")
  }
  return {
    ...frame,
    host,
    warnings,
    errors,
    received,
    connect,
    send,
    nextMessage: () => next(port, "message"),
    nextEvent: (type) => next(events, type),
  }
}

test("standalone active frame persists, reloads and syncs state across tabs without inspector messages", async (t) => {
  const storage = memoryStorage()
  const first = startPreview(t, storage)
  assert.doesNotMatch(first.srcDoc, /STANDALONE_JS|STANDALONE_CSS/)
  assert.deepEqual(await first.connect(), {
    type: "mount",
    previewId: first.previewId,
    mode: "active",
    js: "/* STANDALONE_JS */",
    css: "/* STANDALONE_CSS */",
    snapshot: {},
  })
  first.send("preview-ready", { mountedAt: 123 })
  await first.nextEvent("ready")
  first.send("state-set", { key: "tasks", value: ["A"], revision: 1 })
  assert.equal(await first.nextEvent("warning"), null)
  const key = "app-state:demo:tasks"
  assert.equal(storage.getItem(key), '["A"]')
  first.dispose()
  assert.equal((await first.nextMessage()).type, "dispose")
  assert.deepEqual(first.received, ["mount", "dispose"])
  assert.equal(getEventListeners(first.host, "storage").length, 0)
  assert.equal(getEventListeners(first.host, "message").length, 0)

  const second = startPreview(t, storage)
  assert.notEqual(second.previewId, first.previewId)
  assert.deepEqual((await second.connect()).snapshot, { tasks: ["A"] })
  storage.setItem(key, '["B"]')
  second.host.dispatchEvent(
    Object.assign(new Event("storage"), { key, storageArea: storage })
  )
  const sync = await second.nextMessage()
  assert.equal(sync.type, "state-sync")
  assert.deepEqual(sync.snapshot, { tasks: ["B"] })
  second.send("sync-ack", { revision: sync.revision })
  second.send("preview-ready", { mountedAt: 234 })
  await second.nextEvent("ready")
  second.dispose()
  assert.equal((await second.nextMessage()).type, "dispose")
  assert.deepEqual(second.received, ["mount", "state-sync", "dispose"])
})

test("standalone preview reports storage failures during hydration and active writes", async (t) => {
  const frame = startPreview(t, {
    get length() {
      throw new Error("Storage blocked")
    },
    setItem() {
      throw new Error("Quota exceeded")
    },
  })
  assert.deepEqual(frame.warnings, [STORAGE_UNSAVED_WARNING])
  assert.equal((await frame.connect()).mode, "active")
  frame.send("state-set", { key: "tasks", value: [1], revision: 1 })
  assert.equal(await frame.nextEvent("warning"), STORAGE_UNSAVED_WARNING)
})

test("standalone preview times out stalled boot or render and clears the timer on ready or error", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const boot = startPreview(t, memoryStorage())
  const render = startPreview(t, memoryStorage())
  await render.connect()
  const ready = startPreview(t, memoryStorage())
  await ready.connect()
  ready.send("preview-ready", { mountedAt: 123 })
  await ready.nextEvent("ready")
  const failed = startPreview(t, memoryStorage())
  await failed.connect()
  failed.send("preview-error", {
    error: {
      kind: "runtime",
      name: "Error",
      message: "failed\nnow",
      componentStack: "private stack",
    },
  })
  assert.equal(await failed.nextEvent("failure"), "Error · failed now")
  t.mock.timers.tick(7999)
  assert.deepEqual(boot.errors, [])
  assert.deepEqual(render.errors, [])
  t.mock.timers.tick(1)
  assert.match(boot.errors[0], /超时/)
  assert.match(render.errors[0], /超时/)
  assert.deepEqual(ready.errors, [])
  assert.equal(failed.errors.length, 1)
})
