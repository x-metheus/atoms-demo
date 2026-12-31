import assert from "node:assert/strict"
import crypto from "node:crypto"
import fs from "node:fs"
import { createRequire, registerHooks } from "node:module"
import path from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import vm from "node:vm"
import { parseSync as nativeParseSync } from "oxc-parser"
import { wrap } from "oxc-parser/src-js/wrap"
import { transformSync as nativeTransformSync } from "oxc-transform"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, "..")
const require = createRequire(import.meta.url)

// Enable importing Vite-style `?raw` assets and extensionless `.ts` modules in Node tests.
registerHooks({
  resolve(specifier, context, nextResolve) {
    // Match Vite's resolve.dedupe for the worker and its WASI dependencies.
    if (specifier === "@emnapi/core" || specifier === "@emnapi/runtime") {
      return nextResolve(specifier, { ...context, parentURL: import.meta.url })
    }
    if (specifier.endsWith("?raw") && context.parentURL) {
      const cleanSpec = specifier.slice(0, -4)
      const parentDir = path.dirname(fileURLToPath(context.parentURL))
      const absPath = path.resolve(parentDir, cleanSpec)
      return {
        shortCircuit: true,
        url: `${pathToFileURL(absPath).href}?raw`,
      }
    }
    if (specifier.startsWith("@/")) {
      const candidate = path.resolve(repoRoot, "src", specifier.slice(2))
      for (const full of [
        `${candidate}.ts`,
        `${candidate}.tsx`,
        path.join(candidate, "index.ts"),
      ]) {
        if (fs.existsSync(full)) {
          return {
            shortCircuit: true,
            url: pathToFileURL(full).href,
          }
        }
      }
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      context.parentURL &&
      !path.extname(specifier)
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL))
      const candidate = path.resolve(parentDir, specifier)
      for (const full of [`${candidate}.ts`, `${candidate}.tsx`]) {
        if (fs.existsSync(full)) {
          return {
            shortCircuit: true,
            url: pathToFileURL(full).href,
          }
        }
      }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.endsWith("?raw")) {
      const filePath = fileURLToPath(url.slice(0, -4))
      const rawText = fs.readFileSync(filePath, "utf8")
      return {
        shortCircuit: true,
        format: "module",
        source: `export default ${JSON.stringify(rawText)};`,
      }
    }
    return nextLoad(url, context)
  },
})

const { createInstance: createWasmParser } = require("oxc-parser/workerd")
const { createInstance: createWasmTransform } = require("oxc-transform/workerd")
const bridgeModule = await import("../src/preview/bridge.ts")
const storageModule = await import("../src/preview/storage.ts")
const compilerModule = await import("../src/preview/compiler.ts")

const {
  sha256Base64,
  escapeInlineScript,
  buildTrustedSrcDoc,
  getPreviewRuntimeBundle,
  createPreviewSrcDoc,
  canTransitionLifecycle,
  createPreviewBridge,
} = bridgeModule

const { STORAGE_UNSAVED_WARNING, formatAppStateKey, createAppStateStorage } =
  storageModule

const { CompilerError, createPreviewCompiler } = compilerModule

function createMemoryStorage(options = {}) {
  const map = new Map()
  return {
    get length() {
      return map.size
    },
    key(index) {
      return Array.from(map.keys())[index] ?? null
    },
    getItem(key) {
      return map.has(key) ? map.get(key) : null
    },
    setItem(key, value) {
      if (options.throwOnSet) {
        const err = new Error("QuotaExceededError")
        err.name = "QuotaExceededError"
        throw err
      }
      map.set(key, String(value))
    },
    removeItem(key) {
      if (options.throwOnRemove) {
        throw new Error("Storage disabled")
      }
      map.delete(key)
    },
    _rawMap: map,
  }
}

function collectJsxElements(node, source, out = []) {
  if (!node || typeof node !== "object") {
    return out
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      collectJsxElements(item, source, out)
    }
    return out
  }
  if (
    node.type === "JSXElement" &&
    typeof node.start === "number" &&
    typeof node.end === "number"
  ) {
    const tag =
      node.openingElement?.name?.type === "JSXIdentifier"
        ? node.openingElement.name.name
        : "unknown"
    out.push({
      tag,
      start: node.start,
      end: node.end,
      slice: source.slice(node.start, node.end),
    })
  }
  for (const [k, v] of Object.entries(node)) {
    if (k === "type" || k === "start" || k === "end") continue
    if (v && typeof v === "object") {
      collectJsxElements(v, source, out)
    }
  }
  return out
}

function waitForMicrotasks() {
  return new Promise((resolve) => setTimeout(resolve, 15))
}

test("prebuilt preview-runtime.iife.js exists, parses as valid JS, has no raw </script or process.env", () => {
  const bundlePath = path.resolve(
    repoRoot,
    "src/preview/generated/preview-runtime.iife.js"
  )
  assert.equal(
    fs.existsSync(bundlePath),
    true,
    "preview-runtime.iife.js must exist"
  )

  const bundleCode = fs.readFileSync(bundlePath, "utf8")
  assert.ok(
    bundleCode.length > 1000,
    "preview-runtime.iife.js should be non-trivial"
  )
  assert.equal(
    getPreviewRuntimeBundle(),
    bundleCode,
    "getPreviewRuntimeBundle() should return exact generated bundle"
  )

  // Verify V8 parses the bundle with zero syntax errors.
  assert.doesNotThrow(() => {
    new vm.Script(bundleCode, { filename: "preview-runtime.iife.js" })
  })

  assert.equal(
    /<\/script/i.test(bundleCode),
    false,
    "preview-runtime.iife.js must not contain raw </script"
  )
  assert.equal(
    bundleCode.includes("process.env"),
    false,
    "preview-runtime.iife.js must not contain process.env"
  )
})

test("buildTrustedSrcDoc matches Node SHA-256 exactly, enforces strict CSP, escapes </script, and rejects bad previewId", () => {
  const syntheticRuntime =
    'console.log("hello </script> 中文 🚀");\r\nvar x = "</SCRIPT>";'
  const result = buildTrustedSrcDoc(syntheticRuntime, "preview_main-01")

  const escaped = escapeInlineScript(syntheticRuntime)
  assert.equal(/<\/script/i.test(escaped), false)
  assert.equal(escaped.includes("\r"), false)

  const expectedHash = crypto
    .createHash("sha256")
    .update(escaped, "utf8")
    .digest("base64")

  assert.equal(sha256Base64(escaped), expectedHash)
  assert.equal(result.scriptHash, expectedHash)

  const expectedCsp =
    `default-src 'none'; ` +
    `script-src 'sha256-${expectedHash}' blob:; ` +
    `style-src 'unsafe-inline'; ` +
    `img-src data: blob:; ` +
    `font-src data:; ` +
    `connect-src 'none'; ` +
    `form-action 'none'; ` +
    `object-src 'none'; ` +
    `frame-src 'none';`

  assert.equal(result.csp, expectedCsp)
  assert.ok(
    result.srcDoc.includes(
      `<meta http-equiv="Content-Security-Policy" content="${expectedCsp}" />`
    )
  )
  assert.ok(
    result.srcDoc.includes(
      `<div id="root" data-preview-id="preview_main-01"></div>`
    )
  )
  assert.ok(result.srcDoc.includes(`<script>${escaped}</script>`))

  // Verify createPreviewSrcDoc uses the real generated bundle and matches Node SHA-256.
  const realDoc = createPreviewSrcDoc("preview_live-1")
  const realEscaped = escapeInlineScript(getPreviewRuntimeBundle())
  const realExpectedHash = crypto
    .createHash("sha256")
    .update(realEscaped, "utf8")
    .digest("base64")
  assert.equal(realDoc.scriptHash, realExpectedHash)
  assert.ok(realDoc.srcDoc.includes(`'sha256-${realExpectedHash}'`))
  // User style element must be empty (zero user CSS/JS interpolation).
  assert.ok(
    realDoc.srcDoc.includes('<style id="__preview_user_style__"></style>')
  )

  // Invalid previewIds must throw.
  for (const badId of [
    "",
    "bad id with spaces",
    'bad"quote',
    "<script>",
    "a".repeat(65),
  ]) {
    assert.throws(
      () => buildTrustedSrcDoc("void 0;", badId),
      /Invalid previewId/,
      `Expected invalid previewId "${badId}" to throw`
    )
  }
})

test("oxc-parser + oxc-transform native vs wasm32-wasip1 UTF-16 offset parity on Chinese + Emoji + CRLF + duplicate buttons", async (t) => {
  // Oxc's deferred loaders use the browser's JS WASI implementation and accept local binaries.
  const parser = await createWasmParser(
    WebAssembly.compile(fs.readFileSync(require.resolve("oxc-parser/wasm")))
  )
  t.after(() => parser.dispose())
  const transform = await createWasmTransform(
    WebAssembly.compile(fs.readFileSync(require.resolve("oxc-transform/wasm")))
  )
  t.after(() => transform.dispose())

  const fixture = [
    "function TaskCard({ count }) {",
    '  const title = "🚀✨📋 待办清单"',
    "  return (",
    '    <section data-card="demo">',
    "      <h2>{title}</h2>",
    "      <p>添加备注：写文档 ({count})</p>",
    '      <div className="actions">',
    "        <button>操作</button>",
    "        <button>操作</button>",
    "      </div>",
    "    </section>",
    "  )",
    "}",
    "",
  ].join("\r\n")

  assert.equal(fixture.includes("\r\n"), true)

  const nativeParsed = nativeParseSync("App.jsx", fixture)
  const wasmParsed = wrap(parser.exports.parseSync("App.jsx", fixture))

  assert.equal(nativeParsed.errors.length, 0)
  assert.equal(wasmParsed.errors.length, 0)

  const nativeElements = collectJsxElements(nativeParsed.program, fixture)
  const wasmElements = collectJsxElements(wasmParsed.program, fixture)

  assert.deepEqual(
    wasmElements,
    nativeElements,
    "wasm32-wasip1 and native oxc-parser must produce identical UTF-16 element offsets"
  )

  const pEl = nativeElements.find((el) => el.tag === "p")
  assert.ok(pEl)
  assert.equal(pEl.slice, "<p>添加备注：写文档 ({count})</p>")

  const buttons = nativeElements.filter((el) => el.tag === "button")
  assert.equal(buttons.length, 2)
  assert.equal(buttons[0].slice, "<button>操作</button>")
  assert.equal(buttons[1].slice, "<button>操作</button>")
  assert.notEqual(buttons[0].start, buttons[1].start)
  assert.ok(buttons[0].end < buttons[1].start)

  const transformOpts = {
    jsx: { runtime: "classic" },
    target: "es2020",
    sourcemap: true,
  }
  const nativeOut = nativeTransformSync("App.jsx", fixture, transformOpts)
  const wasmOut = transform.exports.transformSync(
    "App.jsx",
    fixture,
    transformOpts
  )

  assert.equal(nativeOut.errors.length, 0)
  assert.equal(wasmOut.errors.length, 0)
  assert.equal(wasmOut.code, nativeOut.code)
  assert.ok(nativeOut.code.includes("React.createElement"))
  assert.ok(nativeOut.map)
  assert.equal(nativeOut.map.version, 3)
  assert.ok(nativeOut.map.mappings.length > 0)
  assert.ok(wasmOut.map)
  assert.equal(wasmOut.map.mappings, nativeOut.map.mappings)
})

test("tests/fixtures/board/App.jsx compiles cleanly with oxc-transform and resolveRoute passes all 12 edge cases", () => {
  const boardPath = path.resolve(repoRoot, "tests/fixtures/board/App.jsx")
  const source = fs.readFileSync(boardPath, "utf8")

  const parsed = nativeParseSync("App.jsx", source)
  assert.equal(parsed.errors.length, 0)

  const transformed = nativeTransformSync("App.jsx", source, {
    jsx: { runtime: "classic" },
    target: "es2020",
    sourcemap: true,
  })
  assert.equal(transformed.errors.length, 0)
  assert.ok(transformed.code.includes("React.createElement"))
  assert.ok(transformed.map && transformed.map.version === 3)

  // Evaluate transformed board module in an isolated VM context to inspect App and resolveRoute.
  const sandbox = {
    React: {
      createElement: () => null,
      useState: (v) => [v, () => {}],
    },
    useAppState: (_k, d) => [d, () => {}],
  }
  const exportsObj = vm.runInNewContext(
    `(function() {\n"use strict";\n${transformed.code}\nreturn { App, resolveRoute, DEFAULT_TASKS };\n})()`,
    sandbox,
    { filename: "App.jsx" }
  )

  assert.equal(typeof exportsObj.App, "function")
  assert.equal(typeof exportsObj.resolveRoute, "function")
  assert.ok(Array.isArray(exportsObj.DEFAULT_TASKS))

  const tasks = exportsObj.DEFAULT_TASKS
  const resolveRoute = exportsObj.resolveRoute

  const cases = [
    ["1. null route", null, tasks, { page: "board" }],
    ["2. undefined route", undefined, tasks, { page: "board" }],
    ["3. primitive string route", "detail", tasks, { page: "board" }],
    ["4. explicit board route", { page: "board" }, tasks, { page: "board" }],
    ["5. unknown page name", { page: "settings" }, tasks, { page: "board" }],
    ["6. detail missing id", { page: "detail" }, tasks, { page: "board" }],
    [
      "7. detail empty id",
      { page: "detail", id: "" },
      tasks,
      { page: "board" },
    ],
    [
      "8. detail whitespace id",
      { page: "detail", id: "   " },
      tasks,
      { page: "board" },
    ],
    [
      "9. detail numeric id",
      { page: "detail", id: 123 },
      tasks,
      { page: "board" },
    ],
    [
      "10. detail with non-array tasks",
      { page: "detail", id: "task-1" },
      null,
      { page: "board" },
    ],
    [
      "11. detail missing id with malformed task entries",
      { page: "detail", id: "task-missing" },
      [null, {}, { id: "task-1" }],
      { page: "board" },
    ],
    [
      "12. detail valid existing task id",
      { page: "detail", id: "task-2" },
      tasks,
      { page: "detail", id: "task-2" },
    ],
  ]

  assert.equal(cases.length, 12)
  for (const [label, routeInput, tasksInput, expected] of cases) {
    // Spread normalizes the VM realm's Object.prototype for assert/strict deepStrictEqual.
    assert.deepEqual(
      { ...resolveRoute(routeInput, tasksInput) },
      expected,
      label
    )
  }
})

test("storage.ts handles app-state key format, monotonic revisions, quota fallback warning, and cross-tab reload", () => {
  assert.equal(formatAppStateKey("proj-42", "tasks"), "app-state:proj-42:tasks")

  const mem = createMemoryStorage()
  const store = createAppStateStorage({
    projectId: "proj-42",
    storage: mem,
  })

  assert.equal(store.getRevision(), 1)
  assert.equal(store.getWarning(), null)
  assert.equal(store.isPersistentAvailable(), true)

  const r1 = store.set("tasks", [{ id: "t1", title: "写测试" }])
  assert.equal(r1.ok, true)
  assert.equal(r1.revision, 2)
  assert.equal(r1.warning, null)
  assert.equal(
    mem.getItem("app-state:proj-42:tasks"),
    JSON.stringify([{ id: "t1", title: "写测试" }])
  )

  const r2 = store.set("route", { page: "detail", id: "t1" })
  assert.equal(r2.revision, 3)

  // Simulate another tab updating localStorage directly.
  const crossTabEvents = []
  const unsub = store.subscribe((ev) => crossTabEvents.push(ev))
  mem.setItem(
    "app-state:proj-42:tasks",
    JSON.stringify([{ id: "t1", title: "跨标签同步" }])
  )
  const reloaded = store.reloadFromStorage("tasks", "cross-tab")
  assert.equal(store.getRevision(), 4)
  assert.deepEqual(reloaded.tasks, [{ id: "t1", title: "跨标签同步" }])
  assert.equal(crossTabEvents.length, 1)
  assert.equal(crossTabEvents[0].source, "cross-tab")
  unsub()

  // Quota error fallback: keeps in-memory state updated, advances revision, sets warning.
  const quotaMem = createMemoryStorage({ throwOnSet: true })
  const quotaStore = createAppStateStorage({
    projectId: "proj-quota",
    storage: quotaMem,
  })
  const qRes = quotaStore.set("tasks", [{ id: "t2" }])
  assert.equal(qRes.ok, false)
  assert.equal(qRes.revision, 2)
  assert.equal(qRes.warning, STORAGE_UNSAVED_WARNING)
  assert.equal(quotaStore.getWarning(), STORAGE_UNSAVED_WARNING)
  assert.equal(quotaStore.isPersistentAvailable(), false)
  assert.deepEqual(quotaStore.get("tasks"), [{ id: "t2" }])
})

test("createPreviewBridge verifies source, enforces candidate write blocking, promotes atomically, and forwards inspector events", async () => {
  const mem = createMemoryStorage()
  const store = createAppStateStorage({
    projectId: "proj-bridge",
    storage: mem,
  })
  store.set("tasks", [{ id: "task-1" }])

  let transferredPort = null
  const fakeContentWindow = {
    postMessage(msg, _origin, transfer) {
      if (msg?.type === "preview-init-port" && transfer?.[0]) {
        transferredPort = transfer[0]
      }
    },
  }
  const fakeIframe = { contentWindow: fakeContentWindow }

  const receivedInspectorHits = []
  let clearCount = 0
  const rejectedWrites = []
  const readyEvents = []

  const bridge = createPreviewBridge({
    previewId: "preview-cand-1",
    iframe: fakeIframe,
    storage: store,
    windowTarget: null,
    onReady: (ev) => readyEvents.push(ev),
    onWriteRejected: (info) => rejectedWrites.push(info),
    onInspectorSelect: (hit) => receivedInspectorHits.push(hit),
    onInspectorClear: () => {
      clearCount += 1
    },
  })

  try {
    assert.equal(bridge.getLifecycle(), "preparing")
    assert.equal(canTransitionLifecycle("active", "candidate"), false)
    assert.equal(canTransitionLifecycle("candidate", "active"), true)

    // Spoofed boot message from wrong source must be rejected.
    bridge.handleWindowMessage({
      source: { postMessage() {} },
      data: { type: "preview-boot", previewId: "preview-cand-1" },
    })
    assert.equal(transferredPort, null)
    assert.equal(bridge.getSession().portConnected, false)

    // Legitimate boot message from iframe.contentWindow transfers MessagePort.
    bridge.handleWindowMessage({
      source: fakeContentWindow,
      data: { type: "preview-boot", previewId: "preview-cand-1" },
    })
    assert.ok(transferredPort)
    assert.equal(bridge.getSession().portConnected, true)

    const iframeReceived = []
    transferredPort.onmessage = (ev) => {
      const msg = ev.data
      iframeReceived.push(msg)
      if (msg.type === "state-sync") {
        transferredPort.postMessage({
          type: "sync-ack",
          previewId: msg.previewId,
          revision: msg.revision,
        })
      }
    }
    transferredPort.start()

    // Queue mount before port-ready; verify it flushes once port-ready arrives.
    bridge.mount({ js: "function App() {}", css: "", mode: "candidate" })
    transferredPort.postMessage({
      type: "port-ready",
      previewId: "preview-cand-1",
    })
    await waitForMicrotasks()

    assert.equal(bridge.getLifecycle(), "candidate")
    assert.equal(iframeReceived[0]?.type, "mount")
    assert.equal(iframeReceived[0]?.mode, "candidate")

    // Host MUST reject state-set while lifecycle is "candidate".
    const revBeforeCandidateWrite = store.getRevision()
    transferredPort.postMessage({
      type: "state-set",
      previewId: "preview-cand-1",
      key: "tasks",
      value: [{ id: "hacked" }],
      revision: 99,
    })
    await waitForMicrotasks()

    assert.equal(store.getRevision(), revBeforeCandidateWrite)
    assert.deepEqual(store.get("tasks"), [{ id: "task-1" }])
    assert.equal(rejectedWrites.length, 1)
    assert.equal(rejectedWrites[0].lifecycle, "candidate")

    // Preview reports ready.
    transferredPort.postMessage({
      type: "preview-ready",
      previewId: "preview-cand-1",
      mountedAt: 12345,
    })
    await waitForMicrotasks()
    assert.deepEqual(readyEvents, [
      { previewId: "preview-cand-1", mountedAt: 12345 },
    ])

    // Atomic promoteToActive: sends state-sync -> receives sync-ack -> sets mode "active".
    const ack = await bridge.promoteToActive(1000)
    await waitForMicrotasks()
    assert.equal(ack.revision, store.getRevision())
    assert.equal(bridge.getLifecycle(), "active")
    assert.ok(iframeReceived.some((m) => m.type === "state-sync"))
    assert.ok(
      iframeReceived.some((m) => m.type === "set-mode" && m.mode === "active")
    )

    // Now active: state-set persists to storage!
    transferredPort.postMessage({
      type: "state-set",
      previewId: "preview-cand-1",
      key: "tasks",
      value: [{ id: "task-1" }, { id: "task-2" }],
      revision: 3,
    })
    await waitForMicrotasks()
    assert.deepEqual(store.get("tasks"), [{ id: "task-1" }, { id: "task-2" }])

    // Inspector controls & callbacks.
    bridge.setInspectorEnabled(true)
    bridge.clearSelection()
    await waitForMicrotasks()
    assert.ok(
      iframeReceived.some(
        (m) => m.type === "set-inspector" && m.enabled === true
      )
    )
    assert.ok(iframeReceived.some((m) => m.type === "clear-selection"))

    const hit = {
      elementId: "el-1",
      tag: "button",
      text: "新建任务",
      rect: { top: 10, left: 20, width: 80, height: 32 },
      matches: 1,
    }
    transferredPort.postMessage({
      type: "inspector-select",
      previewId: "preview-cand-1",
      hit,
    })
    transferredPort.postMessage({
      type: "inspector-clear",
      previewId: "preview-cand-1",
    })
    await waitForMicrotasks()
    assert.deepEqual(receivedInspectorHits, [hit])
    assert.equal(clearCount, 1)

    // Dispose transitions cleanly and closes port.
    bridge.dispose()
    assert.equal(bridge.getLifecycle(), "disposed")
    await waitForMicrotasks()
    assert.ok(iframeReceived.some((m) => m.type === "dispose"))
  } finally {
    bridge.dispose()
    transferredPort?.close()
  }
})

test("createPreviewCompiler waits for ready, handles code errors, and auto-recreates once on worker crash", async () => {
  const workers = []

  function makeMockWorker() {
    const mock = {
      onmessage: null,
      onerror: null,
      onmessageerror: null,
      terminated: false,
      posted: [],
      postMessage(msg) {
        mock.posted.push(msg)
      },
      terminate() {
        mock.terminated = true
      },
      emitMessage(data) {
        mock.onmessage?.({ data })
      },
      emitCrash(message) {
        mock.onerror?.({ message })
      },
    }
    workers.push(mock)
    return mock
  }

  const compiler = createPreviewCompiler({ workerFactory: makeMockWorker })

  // Start compile before worker is ready; verify it waits for compiler:ready.
  const compilePromise = compiler.compileSource({
    source: "function App() { return <div /> }",
    sourceKey: "v1",
    previewId: "p1",
  })
  assert.equal(workers.length, 1)
  assert.equal(workers[0].posted.length, 0)

  workers[0].emitMessage({ type: "compiler:ready", readyMs: 12.5 })
  await waitForMicrotasks()
  assert.equal(workers[0].posted.length, 1)

  const reqId = workers[0].posted[0].id
  workers[0].emitMessage({
    type: "compiler:result",
    id: reqId,
    js: "function App() { return React.createElement('div', null) }",
    map: null,
    elementIndex: [],
    componentIndex: [],
    durationMs: 2.1,
    previewId: "p1",
  })

  const res = await compilePromise
  assert.ok(res.js.includes("React.createElement"))

  // Code error should reject with typed CompilerError(kind="code") without terminating worker.
  const badCompile = compiler.compileSource({
    source: "function App() { return <div> }",
    sourceKey: "v2",
  })
  await waitForMicrotasks()
  const badId = workers[0].posted[1].id
  workers[0].emitMessage({
    type: "compiler:error",
    id: badId,
    kind: "code",
    message: "Unexpected token",
    diagnostic: {
      phase: "compile",
      code: "JSX_PARSE",
      file: "App.jsx",
      line: 1,
      column: 31,
      message: "Unexpected token",
    },
  })

  await assert.rejects(badCompile, (err) => {
    assert.ok(err instanceof CompilerError)
    assert.equal(err.kind, "code")
    assert.equal(err.diagnostic?.code, "JSX_PARSE")
    assert.equal(err.diagnostic?.line, 1)
    return true
  })
  assert.equal(workers[0].terminated, false)

  // Worker crash rejects in-flight request, clears listeners, terminates dead worker, and auto-recreates once.
  const crashingCompile = compiler.compileSource({
    source: "function App() { return <span /> }",
    sourceKey: "v3",
  })
  await waitForMicrotasks()
  workers[0].emitCrash("WASM OOM")

  await assert.rejects(crashingCompile, (err) => {
    assert.ok(err instanceof CompilerError)
    assert.equal(err.kind, "infra")
    assert.match(err.message, /WASM OOM/)
    return true
  })

  assert.equal(workers[0].terminated, true)
  assert.equal(workers[0].onmessage, null)
  assert.equal(workers[0].onerror, null)
  assert.equal(
    workers.length,
    2,
    "Should automatically recreate worker once on crash"
  )

  // Replacement worker handles the next compile cleanly.
  workers[1].emitMessage({ type: "compiler:ready", readyMs: 8.4 })
  const retryCompile = compiler.compileSource({
    source: "function App() { return <span /> }",
    sourceKey: "v3",
  })
  await waitForMicrotasks()
  const retryId = workers[1].posted[0].id
  workers[1].emitMessage({
    type: "compiler:result",
    id: retryId,
    js: "function App() { return React.createElement('span', null) }",
    map: null,
    elementIndex: [],
    componentIndex: [],
    durationMs: 1.5,
  })
  const retryRes = await retryCompile
  assert.ok(retryRes.js.includes("span"))

  compiler.dispose()
  assert.equal(workers[1].terminated, true)
  assert.equal(workers[1].onmessage, null)
})
