import assert from "node:assert/strict"
import { once } from "node:events"
import { existsSync, readFileSync } from "node:fs"
import { createRequire, registerHooks } from "node:module"
import test from "node:test"
import { setImmediate } from "node:timers/promises"
import { parseSync, Visitor } from "oxc-parser"
import { transformSync } from "oxc-transform"
import { createAppStateStorage } from "../src/preview/storage.ts"

// Load the real stage controller and its Vite imports in Node, without a DOM.
const root = new URL("../src/", import.meta.url)
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier.endsWith("?raw")) {
      return {
        shortCircuit: true,
        url: new URL(specifier, context.parentURL).href,
      }
    }
    if (
      specifier.startsWith("@/") ||
      (context.parentURL?.startsWith(root.href) && specifier.startsWith("."))
    ) {
      const base = specifier.startsWith("@/")
        ? new URL(specifier.slice(2), root)
        : new URL(specifier, context.parentURL)
      for (const ext of [".ts", ".tsx"]) {
        const url = new URL(base.href + ext)
        if (existsSync(url)) return { shortCircuit: true, url: url.href }
      }
    }
    return next(specifier, context)
  },
  load(url, context, next) {
    if (url.endsWith("?raw") || url.endsWith(".tsx")) {
      const text = readFileSync(new URL(url), "utf8")
      const source = url.endsWith("?raw")
        ? `export default ${JSON.stringify(text)}`
        : transformSync("stage.tsx", text, { jsx: { runtime: "automatic" } })
            .code
      return { shortCircuit: true, format: "module", source }
    }
    return next(url, context)
  },
})
const require = createRequire(import.meta.url)
const {
  createPreviewSession,
} = require("../src/components/workspace/PreviewStage.tsx")
const { buildTrustedSrcDoc } = require("../src/preview/bridge.ts")
hooks.deregister()

// Use the real synchronous compile handler. The mock worker controls warmup.
const compilerScope = { postMessage() {} }
globalThis.self = compilerScope
require("../src/preview/compiler.worker.ts")
delete globalThis.self

const files = {
  "App.jsx":
    "function App() {\r\n  return [1].map(n => <button key={n}>记录🚀{n}</button>)\r\n}",
  "styles.css": "button { color: black }",
}
const ref = {
  requestId: "request",
  candidateId: "candidate",
  baseVersionId: "v1",
  attempt: 0,
}
const hit = {
  elementId: "el-1",
  tag: "button",
  text: "记录🚀",
  matches: 1,
  rect: { top: 0, left: 0, width: 80, height: 32 },
}
const routeKey = "app-state:project:route"

function setup(
  t,
  {
    crashOnWarmup = false,
    deferWarmup = false,
    candidateFiles = files,
    candidate = { files: candidateFiles, ref },
    activeVersionId = "v1",
    activeFiles = {
      ...files,
      "App.jsx": "function App(){return <button>旧版</button>}",
    },
  } = {}
) {
  const values = new Map([[routeKey, '"A"']])
  const localStorage = {
    get length() {
      return values.size
    },
    key: (index) => Array.from(values.keys())[index] ?? null,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  }
  const workers = []
  globalThis.window = Object.assign(new EventTarget(), { localStorage })
  globalThis.Worker = class {
    constructor() {
      workers.push(this)
      if (!deferWarmup) {
        queueMicrotask(() => {
          if (crashOnWarmup && workers[0] === this)
            this.onerror?.({ message: "WASM" })
          else
            this.onmessage?.({ data: { type: "compiler:ready", readyMs: 1 } })
        })
      }
    }
    terminate() {
      this.terminated = true
    }
    postMessage(request) {
      compilerScope.postMessage = (data) => this.onmessage({ data })
      compilerScope.onmessage({ data: request })
    }
  }
  const events = []
  const props = {
    projectId: "project",
    includeComponents: true,
    promotionRef: { current: null },
    mode: "preview",
    selectedTarget: null,
    activeVersionId,
    activeFiles,
    candidate,
    onIndexUpdated: (value) => events.push(["index", value]),
    onSelectTarget: (value) => events.push(["selection", value]),
    onCandidateReady: (...args) => events.push(["ready", ...args]),
    onCandidateCodeError: (...args) => events.push(["code", ...args]),
    onCandidateInfraError: (...args) => events.push(["infra", ...args]),
    onCandidateTimeout: (...args) => events.push(["timeout", ...args]),
    onActiveRuntimeError: (value) => events.push(["runtime", value]),
  }
  const stage = { props, workers, values, events }
  stage.session = createPreviewSession("project", (view) => {
    stage.view = view
  })
  stage.session.update(props)
  stage.actions = props.promotionRef.current
  t.after(() => {
    stage.session.dispose()
    delete globalThis.window
    delete globalThis.Worker
    assert.equal(props.promotionRef.current, null)
    assert.ok(workers.every((worker) => worker.terminated))
  })
  return stage
}

async function connect(t, frame, ready = true) {
  const previewId = frame.id
  let port
  const contentWindow = {
    postMessage(_message, _origin, transfer) {
      port = transfer[0]
    },
  }
  frame.iframe.current = { contentWindow }
  frame.bridge.handleWindowMessage({
    source: contentWindow,
    data: { type: "preview-boot", previewId },
  })
  t.after(() => port.close())
  const messages = []
  port.onmessage = ({ data }) => messages.push(data)
  function send(type, payload) {
    port.postMessage({ type, previewId, ...payload })
  }
  async function receive(type) {
    while (!messages.some((message) => message.type === type))
      await once(port, "message", { signal: AbortSignal.timeout(3000) })
    return messages.splice(
      messages.findIndex((message) => message.type === type),
      1
    )[0]
  }
  // A marker on this same port runs after all preceding frame writes.
  function flush() {
    return new Promise((resolve) => {
      const off = frame.bridge.subscribe((event) => {
        if (event.type === "runtime-write-blocked") {
          off()
          resolve()
        }
      })
      send("state-write-blocked", { key: "marker", mode: "candidate" })
    })
  }
  send("port-ready")
  const mount = await receive("mount")
  if (ready) {
    send("preview-ready", { mountedAt: 123 })
    await flush()
  }
  return { send, receive, flush, mount, bridge: frame.bridge }
}

test("both preview sandboxes allow submit events while CSP blocks form navigation and connections", () => {
  for (const path of [
    "components/workspace/PreviewStage.tsx",
    "routes/_authed/preview.$id.tsx",
  ]) {
    const source = readFileSync(new URL(path, root), "utf8")
    const { program, errors } = parseSync(path, source)
    assert.deepEqual(errors, [])
    const frames = []
    new Visitor({
      JSXOpeningElement(node) {
        if (node.name.name === "iframe") frames.push(node)
      },
    }).visit(program)
    assert.ok(frames.length > 0, path)
    for (const frame of frames) {
      const attrs = Object.fromEntries(
        frame.attributes.map(({ name, value }) => [name.name, value?.value])
      )
      assert.equal(attrs.sandbox, "allow-scripts allow-forms", path)
      assert.equal(attrs.referrerPolicy, "no-referrer", path)
    }
  }
  const { csp } = buildTrustedSrcDoc("", "forms")
  const directives = csp.split(";").map((part) => part.trim())
  assert.ok(directives.includes("form-action 'none'"))
  assert.ok(directives.includes("connect-src 'none'"))
})

test("the workspace compiler reports a redeclared useAppState for candidate repair", async (t) => {
  const stage = setup(t, {
    candidateFiles: {
      ...files,
      "App.jsx": `function useAppState() {}\n${files["App.jsx"]}`,
    },
  })
  await setImmediate()
  assert.equal(stage.view.candidate, undefined)
  const [type, candidateRef, diagnostic] = stage.events.at(-1)
  assert.equal(type, "code")
  assert.deepEqual(candidateRef, ref)
  assert.equal(diagnostic.code, "JSX_TRANSFORM")
  assert.match(diagnostic.message, /useAppState/)
})

test("freeze blocks late writes, promotion checks the latest revision and rebinds template selections", async (t) => {
  const stage = setup(t)
  await setImmediate()
  const old = await connect(t, stage.view.active)
  const next = await connect(t, stage.view.candidate, false)
  assert.equal(next.mount.snapshot.route, "A")
  next.send("state-set", { key: "route", value: "ignored", revision: 100 })
  await next.flush()
  old.send("state-set", { key: "tasks", value: ["A", "B"], revision: 1 })
  old.send("state-set", { key: "route", value: "B", revision: 2 })
  await old.flush()
  next.send("preview-ready", { mountedAt: 123 })
  await next.flush()
  assert.deepEqual(stage.events.at(-1), ["ready", ref, files])
  const promotion = stage.actions.promoteCandidate(ref, "v2", files)
  old.send("state-set", { key: "route", value: "late", revision: 3 })
  await old.flush()
  assert.equal((await old.receive("set-mode")).mode, "candidate")
  const sync = await next.receive("state-sync")
  assert.equal(sync.revision, 3)
  assert.deepEqual(sync.snapshot, { tasks: ["A", "B"], route: "B" })
  assert.equal(stage.values.get(routeKey), '"B"')
  next.send("sync-ack", { revision: Infinity })
  next.send("sync-ack", { revision: sync.revision - 1 })
  await next.flush()
  assert.equal(next.bridge.getLifecycle(), "candidate")
  assert.equal(stage.view.active.bridge, old.bridge)
  next.send("sync-ack", { revision: sync.revision })
  await promotion
  assert.equal((await next.receive("set-mode")).mode, "active")
  assert.equal(old.bridge.getLifecycle(), "disposed")
  assert.equal(stage.view.active.bridge, next.bridge)
  const [type, index] = stage.events.at(-1)
  assert.equal(type, "index")
  assert.equal(index.elementIndex[0].sourceKey, "v2")
  assert.equal(index.componentIndex[0].sourceKey, "v2")
  stage.session.update({
    ...stage.props,
    candidate: null,
    mode: "select",
    activeVersionId: "v2",
    activeFiles: files,
  })
  next.send("inspector-select", {
    hit: { ...hit, elementId: index.elementIndex[0].id },
  })
  await next.flush()
  assert.ok(stage.view.confirmation)
  stage.session.confirmTemplate()
  const selected = stage.events.at(-1)[1].selection
  assert.equal(selected.scope, "all-matching")
  assert.equal(selected.sourceKey, "v2")
  next.send("inspector-clear")
  next.send("preview-error", {
    error: { kind: "render", name: "Error", message: "after save" },
  })
  await next.flush()
  assert.deepEqual(stage.events.at(-2), ["selection", null])
  assert.equal(stage.events.at(-1)[0], "runtime")
})

test("a manual reload during handoff requires acknowledgment of the newer snapshot", async (t) => {
  const stage = setup(t)
  await setImmediate()
  await connect(t, stage.view.active)
  const next = await connect(t, stage.view.candidate)
  const promotion = stage.actions.promoteCandidate(ref, "v2", files)
  const first = await next.receive("state-sync")
  stage.values.set(routeKey, '"C"')
  window.dispatchEvent(Object.assign(new Event("storage"), { key: routeKey }))
  await stage.session.reloadStorage()
  next.send("sync-ack", { revision: first.revision })
  const latest = await next.receive("state-sync")
  assert.equal(next.bridge.getLifecycle(), "candidate")
  assert.equal(latest.snapshot.route, "C")
  assert.equal(latest.revision, first.revision + 1)
  next.send("sync-ack", { revision: latest.revision })
  await promotion
  assert.equal(next.bridge.getLifecycle(), "active")
})

test("missing sync-ack reloads the confirmed files and reads current localStorage", async (t) => {
  const stage = setup(t)
  await setImmediate()
  const old = await connect(t, stage.view.active)
  const next = await connect(t, stage.view.candidate)
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const promotion = stage.actions.promoteCandidate(ref, "v2", files)
  await next.receive("state-sync")
  stage.values.set(routeKey, '"B"')
  t.mock.timers.tick(4001)
  await setImmediate()
  assert.equal(old.bridge.getLifecycle(), "disposed")
  assert.equal(next.bridge.getLifecycle(), "disposed")
  const replacement = await connect(t, stage.view.active)
  await promotion
  assert.equal(replacement.mount.mode, "active")
  assert.equal(replacement.mount.snapshot.route, "B")
  assert.equal(replacement.mount.css, files["styles.css"])
  assert.equal(stage.events.at(-1)[1].elementIndex[0].sourceKey, "v2")
})

test("bridge rejects malformed, oversized, duplicate and non-JSON writes and invalid inspector hits", async (t) => {
  const stage = setup(t)
  stage.session.update({ ...stage.props, candidate: null, mode: "select" })
  await setImmediate()
  const active = await connect(t, stage.view.active)
  const good = {
    ...hit,
    elementId: stage.view.active.compiled.elementIndex[0].id,
  }
  active.send("state-set", { key: "route", value: "B", revision: 1 })
  for (const [revision, value] of [
    [1, "replay"],
    [NaN, "bad"],
    [2, "汉".repeat(90000)],
    [3, 1n],
  ]) {
    active.send("state-set", { key: "route", value, revision })
  }
  active.send("preview-error", { error: null })
  for (const invalid of [
    null,
    { ...good, matches: 0 },
    { ...good, rect: { ...good.rect, left: Infinity } },
  ]) {
    active.send("inspector-select", { hit: invalid })
  }
  await active.flush()
  assert.equal(stage.values.get(routeKey), '"B"')
  assert.equal(active.bridge.getSession().lastRevision, 2)
  assert.equal(stage.view.unsaved, true)
  assert.equal(
    stage.events.some(([type]) => type === "selection" || type === "runtime"),
    false
  )
})

test("storage events only reload the stage after explicit confirmation and retain the eager default", async (t) => {
  const stage = setup(t)
  await setImmediate()
  const active = await connect(t, stage.view.active)
  const eager = createAppStateStorage({
    projectId: "project",
  })
  const detach = eager.attachCrossTabListener(window)
  t.after(detach)
  stage.values.set(routeKey, '"B"')
  window.dispatchEvent(
    Object.assign(new Event("storage"), { key: "other:route" })
  )
  assert.equal(stage.view.externalChange, false)
  window.dispatchEvent(Object.assign(new Event("storage"), { key: routeKey }))
  assert.equal(eager.get("route"), "B")
  assert.equal(stage.view.externalChange, true)
  const before = active.bridge.syncState()
  const snapshot = await active.receive("state-sync")
  assert.equal(snapshot.snapshot.route, "A")
  active.send("sync-ack", { revision: snapshot.revision })
  await before
  const reload = stage.session.reloadStorage()
  const external = await active.receive("state-sync")
  assert.equal(external.snapshot.route, "B")
  assert.equal(external.revision, snapshot.revision + 1)
  active.send("sync-ack", { revision: external.revision })
  await reload
  assert.equal(stage.view.externalChange, false)
})

test("a warmup crash and handshake timeout share one retry, with no model repair", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const stage = setup(t, { crashOnWarmup: true })
  await setImmediate()
  await connect(t, stage.view.active)
  t.mock.timers.tick(8001)
  await setImmediate()
  assert.equal(stage.workers.length, 2)
  assert.equal(stage.view.candidate, undefined)
  assert.equal(stage.events.at(-1)[0], "infra")
})

test("a connected candidate timing out before first render is discarded", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const stage = setup(t)
  await setImmediate()
  await connect(t, stage.view.active)
  const next = await connect(t, stage.view.candidate, false)
  t.mock.timers.tick(8001)
  await setImmediate()
  assert.equal(next.bridge.getLifecycle(), "disposed")
  assert.equal(stage.events.at(-1)[0], "timeout")
})

test("script errors after worker recovery report infrastructure failure only", async (t) => {
  const stage = setup(t, { crashOnWarmup: true })
  await setImmediate()
  const next = await connect(t, stage.view.candidate, false)
  next.send("preview-error", {
    error: { kind: "script", name: "ScriptLoadError", message: "CSP" },
  })
  await next.receive("dispose")
  assert.deepEqual(
    stage.events.map(([type]) => type),
    ["index", "infra"]
  )
  assert.equal(stage.workers.length, 2)
})

test("slow idle warmup survives past 8s and top-level/runtime candidate errors route to code repair", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const stage = setup(t, {
    deferWarmup: true,
    activeVersionId: null,
    activeFiles: null,
    candidate: null,
  })
  t.mock.timers.tick(9000)
  stage.workers[0].onmessage({
    data: { type: "compiler:ready", readyMs: 9000 },
  })
  const source =
    "const broken = missingTop\nfunction App(){return <p>{broken}</p>}"
  const candidateRef = { ...ref, baseVersionId: null }
  stage.session.update({
    ...stage.props,
    candidate: { files: { ...files, "App.jsx": source }, ref: candidateRef },
  })
  await setImmediate()
  const next = await connect(t, stage.view.candidate, false)
  next.send("preview-error", {
    error: {
      kind: "script",
      name: "ReferenceError",
      message: "missingTop is not defined",
      line: 1,
      column: 16,
    },
  })
  await next.receive("dispose")
  assert.equal(stage.workers.length, 1)
  assert.deepEqual(stage.events.at(-1), [
    "code",
    candidateRef,
    {
      code: "RENDER_ERROR",
      phase: "mount",
      file: "App.jsx",
      line: 1,
      column: 16,
      message: "ReferenceError · 未定义的标识符 missingTop",
    },
  ])
})

for (const [kind, name, message, expected] of [
  [
    "render",
    "ReferenceError",
    "broken is not defined",
    "ReferenceError · 未定义的标识符 broken",
  ],
  [
    "render",
    "ReferenceError",
    "Can't find variable: broken",
    "ReferenceError · 未定义的标识符 broken",
  ],
  [
    "render",
    "ReferenceError",
    "private content",
    "ReferenceError · 未定义的标识符",
  ],
  [
    "render",
    "ReferenceError",
    "broke is not defined",
    "ReferenceError · 未定义的标识符",
  ],
  ["render", "TypeError", "private content", "TypeError · 组件首次渲染失败"],
  [
    "runtime",
    "SecurityError",
    "The operation is insecure.",
    "SecurityError · 组件首次渲染失败",
  ],
  ["render", "CustomError", "private content", "组件首次渲染失败"],
]) {
  test(`first mount maps original JSX coordinates and sanitizes ${kind}/${name} (${message})`, async (t) => {
    const source = files["App.jsx"].replace("{n}</button>", "{broken}</button>")
    const stage = setup(t, { candidateFiles: { ...files, "App.jsx": source } })
    await setImmediate()
    const next = await connect(t, stage.view.candidate, false)
    const lines = next.mount.js.split("\n")
    const line = lines.findIndex((text) => text.includes("broken")) + 1
    const column = lines[line - 1].indexOf("broken") + 1
    next.send("preview-error", {
      error: {
        kind,
        name,
        message,
        line,
        column,
      },
    })
    await next.receive("dispose")
    const [type, candidateRef, diagnostic] = stage.events.at(-1)
    assert.equal(type, "code")
    assert.deepEqual(candidateRef, ref)
    assert.deepEqual(diagnostic, {
      code: "RENDER_ERROR",
      phase: "mount",
      file: "App.jsx",
      line: 2,
      column: source.split("\n")[1].indexOf("broken") + 1,
      message: expected,
    })
  })
}
