import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { setImmediate } from "node:timers/promises"
import { parseSync } from "oxc-parser"
import {
  buildComponentTarget,
  consumePendingPrompt,
  createWorkspaceController,
  findUnfinishedAssistant,
  getVersionLabel,
} from "../src/components/workspace/workspace-state.ts"
import { instrumentProgram } from "../src/preview/instrument.ts"

const projectId = randomUUID()
const requestId = randomUUID()
const baseVersionId = randomUUID()
const sourceVersionId = randomUUID()
const versionId = randomUUID()
const handoff = { prompt: "创建看板", requestId, createdAt: Date.now() }
const ref = { requestId, baseVersionId, attempt: 0, candidateId: "first" }
const repaired = { ...ref, attempt: 1, candidateId: "second" }
const baseFiles = {
  "App.jsx": "function App() { return <p>原版</p> }",
  "styles.css": "",
}
const files = {
  "App.jsx": "function App() { return <p>新版</p> }",
  "styles.css": "p { color: red }",
}
const proposal = { kind: "app", title: "任务看板", summary: "更新看板", files }
const saved = { status: "saved", versionId, files, title: "任务看板" }
const diagnostic = {
  phase: "mount",
  code: "RENDER_ERROR",
  file: "App.jsx",
  message: "组件首次渲染失败",
}
const url = `/api/projects/${projectId}`
const versionsUrl = `${url}/versions`
const restoreUrl = `${url}/restore`
const requestUrl = `${url}?requestId=${requestId}`
const versionUrl = `${url}?versionId=${versionId}`

function assistant(status, id = requestId) {
  return {
    id: `assistant-${id}`,
    projectId,
    requestId: id,
    role: "assistant",
    status,
    createdAt: "2026-12-01T00:00:00.000Z",
    versionId: status === "saved" ? versionId : null,
    parts: [{ type: "data-status", data: { status } }],
  }
}

function detail(status, candidate = ref) {
  const currentVersionId = status === "saved" ? versionId : baseVersionId
  return {
    project: {
      id: projectId,
      title: status === "saved" ? "任务看板" : "未命名项目",
      currentVersionId,
    },
    version: {
      id: currentVersionId,
      files: status === "saved" ? files : baseFiles,
    },
    versions:
      status === "saved"
        ? [{ id: versionId }, { id: baseVersionId }]
        : [{ id: baseVersionId }],
    messages: status ? [assistant(status)] : [],
    requestStatus: status && {
      ...candidate,
      status,
      versionId: status === "saved" ? versionId : null,
      proposal: status === "pending" ? proposal : null,
    },
  }
}

function stream(...events) {
  const frames = events
    .map((event) => `data: ${JSON.stringify(event)}\n\n`)
    .join("")
  return new Response(`${frames}data: [DONE]\n\n`, {
    headers: { "Content-Type": "text/event-stream" },
  })
}

function proposed(candidate = ref) {
  return { type: "data-proposal", data: { ref: candidate, proposal } }
}

function restoreResponse({ requestId }) {
  const assistantMessage = assistant("pending", requestId)
  assistantMessage.parts.unshift({ type: "text", text: "恢复历史源码" })
  return Response.json({
    ref: { ...ref, requestId },
    proposal,
    sourceVersionId,
    assistantMessage,
  })
}

function setup(responses, initial = detail(), modelConfigured = true, options) {
  const requests = []
  const promoted = []
  const discarded = []
  const reloaded = []
  const preview = {
    async promoteCandidate(...args) {
      promoted.push(args)
    },
    async reloadActiveVersion(...args) {
      reloaded.push(args)
    },
    discardCandidate(candidate) {
      discarded.push(candidate)
    },
  }
  const workspace = createWorkspaceController(
    { detail: initial, modelConfigured },
    { current: preview },
    async (path, { body, signal, method }) => {
      const request = { path, body: body && JSON.parse(body), signal, method }
      requests.push(request)
      const response = responses.shift()
      if (response instanceof Error) throw response
      return typeof response === "function" ? response(request.body) : response
    },
    options
  )
  return {
    workspace,
    snapshot: workspace.getSnapshot,
    preview,
    promoted,
    discarded,
    reloaded,
    requests,
    paths: () => requests.map(({ path }) => path),
  }
}

test("the home handoff consumes only this project's prompt and clears navigation fallback without losing router state", () => {
  const key = `atoms:pending-prompt:${projectId}`
  const values = new Map([
    [key, JSON.stringify(handoff)],
    ["atoms:pending-prompt:other", "other"],
  ])
  const browser = {
    sessionStorage: {
      getItem: (key) => values.get(key) ?? null,
      removeItem: (key) => values.delete(key),
    },
    history: {
      state: { __TSR_index: 3 },
      replaceState(state) {
        this.state = state
      },
    },
  }
  const consume = () =>
    consumePendingPrompt(
      projectId,
      browser,
      browser.history.state.pendingPrompt
    )
  assert.deepEqual(consume(), handoff)
  assert.equal(consume(), undefined)
  assert.deepEqual([...values.keys()], ["atoms:pending-prompt:other"])
  values.set(key, "bad JSON")
  assert.equal(consume(), undefined)
  assert.equal(values.has(key), false)
  Object.defineProperty(browser, "sessionStorage", {
    get() {
      throw new Error("disabled")
    },
  })
  browser.history.state.pendingPrompt = handoff
  assert.deepEqual(consume(), handoff)
  assert.deepEqual(browser.history.state, { __TSR_index: 3 })
  assert.equal(consume(), undefined)
})

test("an empty project starts once with the home request ID, unless generation is disabled", async () => {
  const initial = {
    ...detail(),
    project: { id: projectId, currentVersionId: null },
    version: null,
    versions: [],
  }
  const { workspace, requests, snapshot } = setup(
    [
      stream(
        { type: "text-delta", delta: "答复" },
        { type: "data-status", data: { status: "answered" } }
      ),
    ],
    initial
  )
  const first = workspace.start(handoff)
  await workspace.start(handoff)
  assert.equal(snapshot().stageStatus, "generating")
  await first
  await workspace.start(handoff)
  assert.equal(requests.length, 1)
  assert.deepEqual(requests[0].body, {
    projectId,
    requestId,
    baseVersionId: null,
    message: handoff.prompt,
    readOnly: false,
  })
  assert.equal(snapshot().messages[1].status, "answered")
  assert.equal(snapshot().stageStatus, "idle")
  const disabled = setup([], initial, false)
  await disabled.workspace.start(handoff)
  assert.deepEqual(disabled.requests, [])
})

test("version labels follow newest-first summaries and recovery skips users and terminal rows", () => {
  const { versions } = detail("saved")
  assert.equal(getVersionLabel(versions, versionId), "v2")
  assert.equal(getVersionLabel(versions, baseVersionId), "v1")
  assert.equal(getVersionLabel([], null), null)
  assert.equal(getVersionLabel(versions, "unknown"), null)
  const terminal = ["answered", "failed", "cancelled", "saved"].map((status) =>
    assistant(status, randomUUID())
  )
  const rows = [{ ...assistant("generating"), role: "user" }, ...terminal]
  assert.equal(findUnfinishedAssistant(rows), undefined)
  for (const status of ["generating", "repairing", "pending"]) {
    const row = assistant(status)
    assert.equal(findUnfinishedAssistant([row, ...rows]), row)
  }
})

test("only a matching ready callback confirms once and promotion completes before the new version becomes active", async () => {
  const { workspace, snapshot, requests, preview, paths } = setup([
    stream(proposed()),
    Response.json(saved),
  ])
  const promotion = Promise.withResolvers()
  let args
  preview.promoteCandidate = (...values) => {
    args = values
    return promotion.promise
  }
  await workspace.start(handoff)
  assert.equal(snapshot().stageStatus, "checking")
  assert.deepEqual(snapshot().activeCandidate, { ref, proposal, files })
  for (const change of [
    { candidateId: "old" },
    { attempt: 1 },
    { requestId: randomUUID() },
    { baseVersionId: null },
  ]) {
    await workspace.candidateReady({ ...ref, ...change }, files)
  }
  const saving = workspace.candidateReady(ref, files)
  await workspace.candidateReady(ref, files)
  await setImmediate()
  assert.deepEqual(paths(), ["/api/chat", versionsUrl])
  assert.deepEqual(requests[1].body, { ...ref, outcome: "ready" })
  assert.deepEqual(args, [ref, versionId, files])
  assert.equal(snapshot().stageStatus, "saving")
  assert.equal(snapshot().activeVersionId, baseVersionId)
  assert.ok(snapshot().activeCandidate)
  promotion.resolve()
  await saving
  assert.equal(snapshot().stageStatus, "saved")
  assert.equal(snapshot().projectTitle, "任务看板")
  assert.equal(snapshot().activeVersionId, versionId)
  assert.deepEqual(snapshot().activeFiles, files)
  assert.equal(snapshot().activeCandidate, null)
  assert.equal(snapshot().messages.at(-1).versionId, versionId)
  assert.equal(snapshot().versions[0].summary, proposal.summary)
})

test("a confirmed component replaces an element, preserves UTF-16 ranges and expires on promotion", async () => {
  const initial = detail()
  const declaration = "function BoardPage() {\r\n  return <p>看板📝</p>\r\n}"
  const source = `// 任务📌\r\n${declaration}\r\nfunction App() { return <BoardPage /> }`
  initial.version.files = {
    "App.jsx": source,
    "styles.css": "p { color: navy }",
  }
  const { componentIndex } = instrumentProgram(
    parseSync("App.jsx", source).program,
    source,
    baseVersionId,
    { includeComponents: true }
  )
  const [page, root] = componentIndex
  const start = source.indexOf(declaration)
  const range = {
    start,
    end: start + declaration.length,
    originalSource: declaration,
  }
  const replacementSource = declaration.replace("看板", "搜索")
  const candidate = {
    kind: "component",
    componentId: page.id,
    componentName: page.name,
    target: { baseVersionId, ...range },
    replacementSource,
    summary: "仅修改 BoardPage",
  }
  const updated = {
    ...initial.version.files,
    "App.jsx": source.replace(declaration, replacementSource),
  }
  const { workspace, snapshot, requests } = setup(
    [
      stream({ type: "data-proposal", data: { ref, proposal: candidate } }),
      Response.json({ ...saved, files: updated }),
    ],
    initial
  )
  const element = { selection: { kind: "element", sourceKey: baseVersionId } }
  workspace.selectTarget(element)
  assert.equal(buildComponentTarget(snapshot(), root), null)
  const target = buildComponentTarget(snapshot(), page)
  assert.equal(snapshot().selectedTarget, element)
  assert.deepEqual(target, {
    label: "App.jsx › BoardPage",
    repeatedContext: true,
    selection: {
      ...range,
      kind: "component",
      sourceKey: baseVersionId,
      componentId: page.id,
      componentName: "BoardPage",
      scope: "all-matching",
    },
  })
  workspace.selectTarget(target)
  await workspace.send("修改标题", false, requestId)
  assert.deepEqual(requests[0].body.selection, target.selection)
  assert.deepEqual(snapshot().activeCandidate.files, updated)
  await workspace.candidateReady(ref, updated)
  assert.equal(snapshot().selectedTarget, null)
  assert.equal(buildComponentTarget(snapshot(), page), null)
  workspace.selectTarget(target)
  await workspace.send("复用旧引用", false)
  assert.match(snapshot().errorBanner, /选区已过期/)
  assert.equal(requests.length, 2)
})

test("restore checks a historical snapshot without a model and promotes it as a new version only after confirmation", async () => {
  const initial = detail()
  initial.versions.push({ id: sourceVersionId })
  const { workspace, snapshot, paths, requests, promoted } = setup(
    [restoreResponse, Response.json(saved)],
    initial,
    false
  )
  await workspace.restoreVersion(baseVersionId)
  assert.deepEqual(paths(), [])
  const restoring = workspace.restoreVersion(sourceVersionId)
  await workspace.restoreVersion(sourceVersionId)
  await restoring
  const { requestId } = requests[0].body
  const candidate = { ...ref, requestId }
  assert.deepEqual(paths(), [restoreUrl])
  assert.equal(requests[0].method, "POST")
  assert.deepEqual(requests[0].body, {
    requestId,
    baseVersionId,
    sourceVersionId,
  })
  assert.equal(snapshot().activeRequestId, requestId)
  assert.equal(snapshot().stageStatus, "checking")
  assert.equal(snapshot().messages.length, 1)
  assert.equal(snapshot().messages[0].id, `assistant-${requestId}`)
  assert.equal(snapshot().messages[0].status, "pending")
  assert.deepEqual(snapshot().activeCandidate, {
    ref: candidate,
    proposal,
    files,
  })
  assert.equal(snapshot().activeVersionId, baseVersionId)
  assert.deepEqual(promoted, [])
  await workspace.candidateReady(candidate, files)
  assert.deepEqual(paths(), [restoreUrl, versionsUrl])
  assert.equal(requests[1].method, "POST")
  assert.deepEqual(requests[1].body, { ...candidate, outcome: "ready" })
  assert.deepEqual(promoted, [[candidate, versionId, files]])
  assert.equal(snapshot().stageStatus, "saved")
  assert.equal(snapshot().projectTitle, "任务看板")
  assert.equal(snapshot().activeVersionId, versionId)
  assert.deepEqual(snapshot().activeFiles, files)
  assert.deepEqual(
    snapshot().versions.map(({ id }) => id),
    [versionId, baseVersionId, sourceVersionId]
  )
  assert.equal(snapshot().versions[0].parentId, baseVersionId)
  assert.equal(snapshot().messages[0].versionId, versionId)
  assert.equal(snapshot().messages[0].parts[0].text, "恢复历史源码")
})

test("a late restore response after cancellation cannot replace a newer turn", async () => {
  const pending = Promise.withResolvers()
  const { workspace, snapshot, requests, paths } = setup([
    pending.promise,
    Response.json({ status: "cancelled", versionId: null }),
    stream(proposed()),
  ])
  const restoring = workspace.restoreVersion(sourceVersionId)
  await workspace.cancel()
  await workspace.send("更新看板", false, requestId)
  assert.equal(requests[0].signal.aborted, true)
  pending.resolve(restoreResponse(requests[0].body))
  await restoring
  assert.deepEqual(paths(), [restoreUrl, "/api/chat/cancel", "/api/chat"])
  assert.equal(snapshot().activeRequestId, requestId)
  assert.deepEqual(snapshot().activeCandidate.ref, ref)
  assert.equal(snapshot().messages.length, 2)
})

test("restore code errors report final failure without model repair, including after refresh", async () => {
  for (const refresh of [false, true]) {
    const pending = detail("pending")
    pending.requestStatus.origin = "restore"
    const { workspace, snapshot, paths, requests, promoted } = setup(
      [
        refresh ? Response.json(pending) : restoreResponse,
        Response.json({ status: "failed" }),
      ],
      refresh ? pending : detail()
    )
    if (refresh) await workspace.start()
    else await workspace.restoreVersion(sourceVersionId)
    const candidate = snapshot().activeCandidate.ref
    await workspace.candidateCodeError(candidate, diagnostic)
    await workspace.candidateReady(candidate, files)
    assert.deepEqual(paths(), [refresh ? requestUrl : restoreUrl, versionsUrl])
    assert.equal(requests[1].method, "POST")
    assert.deepEqual(requests[1].body, { ...candidate, outcome: "failed" })
    assert.equal(snapshot().activeVersionId, baseVersionId)
    assert.deepEqual(snapshot().activeFiles, baseFiles)
    assert.equal(snapshot().activeCandidate, null)
    assert.equal(snapshot().messages.at(-1).status, "failed")
    assert.equal(snapshot().canRetryGenerate, false)
    assert.equal(snapshot().errorBanner, "历史快照预览失败，已保留当前版本。")
    assert.deepEqual(promoted, [])
  }
})

test("a restore conflict refreshes the project and clears old targets without staging a candidate", async () => {
  const { workspace, snapshot, paths, promoted } = setup([
    new Response(null, { status: 409 }),
    Response.json(detail("saved")),
  ])
  workspace.selectTarget({
    selection: { kind: "component", sourceKey: baseVersionId },
  })
  await workspace.restoreVersion(sourceVersionId)
  assert.deepEqual(paths(), [restoreUrl, url])
  assert.equal(snapshot().activeVersionId, versionId)
  assert.deepEqual(snapshot().activeFiles, files)
  assert.deepEqual(snapshot().messages, detail("saved").messages)
  assert.equal(snapshot().selectedTarget, null)
  assert.equal(snapshot().activeCandidate, null)
  assert.equal(snapshot().activeRequestId, null)
  assert.match(snapshot().errorBanner, /刷新/)
  assert.deepEqual(promoted, [])
})

test("401 during chat, project recovery or saving prompts sign-in without retrying a save", async (t) => {
  for (const path of ["/api/chat", requestUrl, versionsUrl]) {
    const onUnauthorized = t.mock.fn()
    const unauthorized = Response.json(
      { error: { code: "UNAUTHORIZED" } },
      { status: 401 }
    )
    const saving = path === versionsUrl
    const { workspace, snapshot, paths } = setup(
      saving ? [stream(proposed()), unauthorized] : [unauthorized],
      path === requestUrl ? detail("pending") : detail(),
      true,
      { onUnauthorized }
    )
    await workspace.start(handoff)
    if (saving) await workspace.candidateReady(ref, files)
    assert.equal(onUnauthorized.mock.callCount(), 1)
    assert.equal(snapshot().errorBanner, "登录状态已过期，请重新登录。")
    assert.equal(snapshot().pendingSave, null)
    await workspace.retrySave()
    assert.deepEqual(paths(), saving ? ["/api/chat", versionsUrl] : [path])
  }
})

test("a lost receipt queries the original request and loads a committed version without a second confirmation", async () => {
  const { workspace, snapshot, paths, promoted } = setup([
    stream(proposed()),
    new TypeError("offline"),
    Response.json(detail("saved")),
    Response.json(detail("saved")),
  ])
  await workspace.start(handoff)
  await workspace.candidateReady(ref, files)
  assert.equal(snapshot().stageStatus, "error")
  assert.deepEqual(snapshot().pendingSave.ref, ref)
  assert.equal(snapshot().canRetryGenerate, false)
  assert.equal(snapshot().activeVersionId, baseVersionId)
  await workspace.retryGenerate(false)
  await workspace.send("不可发送", false)
  const retry = workspace.retrySave()
  await workspace.retrySave()
  await retry
  assert.deepEqual(paths(), ["/api/chat", versionsUrl, requestUrl, versionUrl])
  assert.deepEqual(promoted, [[ref, versionId, files]])
  assert.equal(snapshot().pendingSave, null)
  assert.equal(snapshot().stageStatus, "saved")
})

test("a 503 keeps the checked iframe and only a matching pending status can resend the reference", async () => {
  const { workspace, snapshot, paths, requests } = setup([
    stream(proposed()),
    new Response(null, { status: 503 }),
    Response.json(detail("pending")),
    Response.json(saved),
  ])
  await workspace.start(handoff)
  const candidate = snapshot().activeCandidate
  await workspace.candidateReady(ref, files)
  assert.equal(snapshot().activeCandidate, candidate)
  await workspace.retrySave()
  assert.deepEqual(paths(), ["/api/chat", versionsUrl, requestUrl, versionsUrl])
  assert.deepEqual(requests[3].body, requests[1].body)
  assert.equal(snapshot().pendingSave, null)
  assert.equal(snapshot().stageStatus, "saved")
})

test("conflict and superseded save retries discard the candidate and refresh the project", async () => {
  for (const retry of [false, true]) {
    const outcome = retry
      ? [new Error("offline"), Response.json(detail("pending", repaired))]
      : [Response.json({ status: "conflict" }, { status: 409 })]
    const { workspace, snapshot, paths, discarded } = setup([
      stream(proposed()),
      ...outcome,
      Response.json(detail("saved")),
    ])
    await workspace.start(handoff)
    await workspace.candidateReady(ref, files)
    if (retry) await workspace.retrySave()
    assert.deepEqual(paths(), [
      "/api/chat",
      versionsUrl,
      ...(retry ? [requestUrl] : []),
      url,
    ])
    assert.deepEqual(discarded, [ref])
    assert.equal(snapshot().activeCandidate, null)
    assert.equal(snapshot().pendingSave, null)
    assert.equal(snapshot().activeVersionId, versionId)
    assert.match(snapshot().errorBanner, /刷新/)
  }
})

test("a first code error only repairs, merges into one assistant and rejects late callbacks from attempt zero", async () => {
  const { workspace, snapshot, paths, requests } = setup([
    stream(proposed()),
    stream(
      {
        type: "data-repair",
        data: { attempt: 1, state: "repairing", message: "修复中" },
      },
      proposed(repaired)
    ),
    Response.json({ status: "failed" }),
  ])
  await workspace.start(handoff)
  const id = snapshot().messages[1].id
  const repairing = workspace.candidateCodeError(ref, diagnostic)
  assert.equal(snapshot().stageStatus, "repairing")
  assert.equal(snapshot().activeCandidate, null)
  await workspace.candidateCodeError(ref, diagnostic)
  await repairing
  await workspace.candidateReady(ref, files)
  await workspace.failCandidate(ref, "过期事件")
  assert.deepEqual(paths(), ["/api/chat", "/api/chat/repair"])
  assert.deepEqual(requests[1].body, { projectId, ...ref, diagnostic })
  assert.equal(snapshot().messages.length, 2)
  assert.equal(snapshot().messages[1].id, id)
  assert.equal(snapshot().stageStatus, "checking")
  assert.deepEqual(snapshot().activeCandidate.ref, repaired)
  await workspace.candidateCodeError(repaired, diagnostic)
  assert.deepEqual(requests[2].body, { ...repaired, outcome: "failed" })
  assert.deepEqual(paths(), ["/api/chat", "/api/chat/repair", versionsUrl])
  assert.equal(snapshot().canRetryGenerate, true)
  assert.equal(snapshot().messages[1].status, "failed")
  assert.match(snapshot().errorBanner, /修复后仍无法预览/)
  assert.equal(snapshot().activeVersionId, baseVersionId)
})

test("the repair JSON responses either stop or recover by request ID", async () => {
  const stopped = setup([
    stream(proposed()),
    Response.json({
      kind: "repair-stopped",
      status: "failed",
      stopReason: "OUT_OF_SCOPE_ERROR",
      message: "已停止修复",
    }),
  ])
  await stopped.workspace.start(handoff)
  await stopped.workspace.candidateCodeError(ref, diagnostic)
  assert.equal(stopped.snapshot().errorBanner, "已停止修复")
  assert.equal(stopped.snapshot().canRetryGenerate, true)
  assert.deepEqual(stopped.paths(), ["/api/chat", "/api/chat/repair"])
  const ignored = setup([
    stream(proposed()),
    Response.json({
      kind: "repair-ignored",
      status: "pending",
      versionId: null,
    }),
    Response.json(detail("pending", repaired)),
  ])
  await ignored.workspace.start(handoff)
  await ignored.workspace.candidateCodeError(ref, diagnostic)
  assert.deepEqual(ignored.paths(), [
    "/api/chat",
    "/api/chat/repair",
    requestUrl,
  ])
  assert.deepEqual(ignored.snapshot().activeCandidate.ref, repaired)
})

test("a replay reconciles the server row and infrastructure errors only report final failure", async () => {
  const replay = detail("pending")
  const { workspace, snapshot, paths, requests } = setup([
    Response.json({
      kind: "replay",
      requestStatus: replay.requestStatus,
      assistantMessage: replay.messages[0],
    }),
    Response.json({ status: "failed" }),
  ])
  await workspace.start(handoff)
  assert.equal(snapshot().messages.at(-1).id, replay.messages[0].id)
  assert.equal(snapshot().stageStatus, "checking")
  await workspace.failCandidate(ref, "预览超时")
  assert.deepEqual(paths(), ["/api/chat", versionsUrl])
  assert.deepEqual(requests[1].body, { ...ref, outcome: "failed" })
  assert.equal(snapshot().activeCandidate, null)
  assert.equal(snapshot().errorBanner, "预览超时")
  assert.equal(snapshot().canRetryGenerate, true)
})

test("a replay without an assistant can repair and a definitive failed receipt is not a lost save", async () => {
  const { workspace, snapshot, paths } = setup([
    Response.json({
      kind: "replay",
      requestStatus: detail("pending").requestStatus,
    }),
    stream(
      {
        type: "data-repair",
        data: { attempt: 1, state: "repairing", message: "修复中" },
      },
      proposed(repaired)
    ),
    Response.json({ status: "failed" }),
  ])
  await workspace.start(handoff)
  assert.equal(snapshot().messages.at(-1).status, "pending")
  await workspace.candidateCodeError(ref, diagnostic)
  await workspace.candidateReady(repaired, files)
  assert.deepEqual(paths(), ["/api/chat", "/api/chat/repair", versionsUrl])
  assert.equal(snapshot().pendingSave, null)
  assert.equal(snapshot().stageStatus, "error")
  assert.equal(snapshot().canRetryGenerate, true)
})

test("retry generation preserves the message, selection and read-only mode but starts a new request", async () => {
  const { workspace, snapshot, requests } = setup([
    Response.json(
      { error: { code: "PROJECT_BUSY", message: "请稍后重试" } },
      { status: 429 }
    ),
    new TypeError("offline"),
  ])
  const selection = {
    sourceKey: baseVersionId,
    kind: "element",
    scope: "single",
  }
  workspace.selectTarget({ selection })
  await workspace.send("解释按钮", true)
  assert.equal(snapshot().canRetryGenerate, true)
  assert.equal(snapshot().errorBanner, "请稍后重试")
  await workspace.retryGenerate(true)
  assert.notEqual(requests[1].body.requestId, requests[0].body.requestId)
  assert.deepEqual(requests[1].body, {
    ...requests[0].body,
    requestId: requests[1].body.requestId,
  })
  assert.deepEqual(requests[1].body.selection, selection)
  assert.equal(snapshot().messages.at(-1).status, "failed")
  assert.match(snapshot().errorBanner, /网络/)
})

test("cancel aborts the client, rejects late callbacks and respects a concurrent commit", async () => {
  for (const committed of [false, true]) {
    const inflight = Promise.withResolvers()
    const { workspace, snapshot, requests, paths, discarded } = setup([
      stream(proposed()),
      inflight.promise,
      Response.json({
        status: committed ? "saved" : "cancelled",
        versionId: committed ? versionId : null,
      }),
      Response.json(detail("saved")),
    ])
    await workspace.start(handoff)
    const saving = workspace.candidateReady(ref, files)
    await workspace.cancel()
    assert.equal(requests[1].signal.aborted, true)
    assert.deepEqual(requests[2].body, { projectId, requestId })
    inflight.resolve(Response.json(saved))
    await saving
    await workspace.candidateCodeError(ref, diagnostic)
    assert.deepEqual(paths(), [
      "/api/chat",
      versionsUrl,
      "/api/chat/cancel",
      ...(committed ? [versionUrl] : []),
    ])
    assert.deepEqual(discarded, committed ? [] : [ref])
    assert.equal(snapshot().stageStatus, committed ? "saved" : "idle")
    assert.equal(
      snapshot().messages.at(-1).status,
      committed ? "saved" : "cancelled"
    )
    assert.equal(
      snapshot().activeVersionId,
      committed ? versionId : baseVersionId
    )
  }
})

test("refresh polls a non-last assistant every 1500ms until a pending proposal, without calling the model", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const initial = detail("generating")
  initial.messages.push(assistant("answered", randomUUID()))
  const { workspace, snapshot, paths } = setup(
    [
      Response.json(detail("repairing", repaired)),
      Response.json(detail("pending", repaired)),
    ],
    initial
  )
  await workspace.start(handoff)
  assert.equal(snapshot().stageStatus, "repairing")
  assert.equal(snapshot().messages[0].status, "repairing")
  t.mock.timers.tick(1499)
  assert.deepEqual(paths(), [requestUrl])
  t.mock.timers.tick(1)
  await setImmediate()
  assert.deepEqual(snapshot().activeCandidate.ref, repaired)
  assert.equal(snapshot().stageStatus, "checking")
  t.mock.timers.tick(3000)
  assert.deepEqual(paths(), [requestUrl, requestUrl])
})

test("an interrupted stream checks request status and never verifies a stale or missing proposal", async () => {
  const pending = detail("pending")
  for (const change of [{ baseVersionId: randomUUID() }, { proposal: null }]) {
    const { workspace, snapshot, paths } = setup([
      stream({ type: "text-start", id: "reply" }),
      Response.json({
        ...pending,
        requestStatus: { ...pending.requestStatus, ...change },
      }),
      Response.json(detail("failed")),
    ])
    await workspace.start(handoff)
    assert.deepEqual(paths(), ["/api/chat", requestUrl, url])
    assert.equal(snapshot().activeCandidate, null)
    assert.equal(snapshot().activeVersionId, baseVersionId)
    assert.match(snapshot().errorBanner, /刷新/)
  }
})

test("leaving during recovery clears polling and a settled request loads its saved files", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const initial = detail("generating")
  const polling = setup([Response.json(initial)], initial)
  await polling.workspace.start()
  polling.workspace.dispose()
  t.mock.timers.tick(3000)
  assert.deepEqual(polling.paths(), [requestUrl])
  const settled = setup([Response.json(detail("saved"))], initial)
  await settled.workspace.start()
  assert.deepEqual(settled.paths(), [requestUrl])
  assert.deepEqual(settled.reloaded, [[versionId, files]])
  assert.equal(settled.snapshot().stageStatus, "saved")
})
