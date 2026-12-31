import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { it } from "node:test"
import { convertArrayToReadableStream, MockLanguageModelV4 } from "ai/test"
import { inArray } from "drizzle-orm"
import { handleChatPost } from "../src/agent/agent.server.ts"
import { getAuth } from "../src/db/auth.server.ts"
import { getDb, getPool } from "../src/db/client.server.ts"
import { user } from "../src/db/schema.ts"
import {
  computeVersionDiffSummary,
  confirmVersionBodySchema,
  createVersionsService,
  getDefaultService,
  restoreBodySchema,
  toPublicMessage,
} from "../src/db/versions.server.ts"
import { buildCandidateFiles } from "../src/editor/candidate.ts"
import {
  offsetToLineColumn,
  parseAndInstrument,
} from "../src/preview/instrument.ts"
import { Route as restoreRoute } from "../src/routes/api/projects.$id.restore.ts"

delete process.env.ATOMS_ENABLE_COMPONENTS

const USER_A = "user-a"
const header = "function BoardPage(\r\n  { tasks, onOpen }\r\n) "
const cards =
  "tasks.map(task => <TaskCard key={task.id} task={task} onOpen={onOpen} />)"
const body = `{\r\n  return <main>看板📌{${cards}}</main>\r\n}`
const search = [
  "{",
  '  const [query, setQuery] = React.useState("")',
  "  const filtered = tasks.filter(task => task.title.includes(query))",
  "  return <main>看板📌<input value={query} onChange={e => setQuery(e.target.value)} />",
  `    {${cards.replace("tasks.map", "filtered.map")}}</main>`,
  "}",
].join("\r\n")
const jsx = [
  "// 任务清单📝",
  "function TaskCard({ task, onOpen }) { return <button onClick={() => onOpen(task.id)}>{task.title}</button> }",
  header + body,
  "function TaskDetailPage({ task }) { return <article>详情 {task.title}</article> }",
  "function App() {",
  '  const [tasks] = useAppState("tasks", [])',
  "  const [id, onOpen] = React.useState(null)",
  "  const task = tasks.find(t => t.id === id)",
  "  return task ? <TaskDetailPage task={task} /> : <BoardPage tasks={tasks} onOpen={onOpen} />",
  "}",
].join("\r\n")
const files = {
  "App.jsx": jsx,
  "styles.css": "/* 样式 */\r\nmain { color: red }\r\n",
}
const olderFiles = {
  "App.jsx": "function App() { return <p>初版</p> }",
  "styles.css": "p{}",
}
const usage = { inputTokens: { total: 10 }, outputTokens: { total: 4 } }
const render = {
  phase: "mount",
  code: "RENDER_ERROR",
  file: "App.jsx",
  message: "ReferenceError: badCount is not defined",
}
const call = (toolName, input = {}) => ({
  type: "tool-call",
  toolCallId: randomUUID(),
  toolName,
  input: JSON.stringify(input),
})
const edit = (replacementSource) =>
  call("editComponent", { replacementSource, summary: "仅修改引用组件" })
const editBoard = (source) =>
  edit(`function BoardPage({tasks,onOpen}) ${source}`)
const toolNames = ({ tools }) => (tools ?? []).map(({ name }) => name).sort()
const context = ({ prompt }) =>
  JSON.parse(prompt.find(({ role }) => role === "user").content[0].text)

function mock(outputs) {
  return new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            decision: { intent: "update", steps: ["修改引用组件"] },
          }),
        },
      ],
      finishReason: { unified: "stop" },
      usage,
      warnings: [],
    }),
    doStream: async (options) => {
      const step = outputs.shift()
      if (!step) throw new Error("Unexpected inference")
      const output = typeof step === "function" ? step(options) : step
      const text = typeof output === "string"
      const parts = text
        ? [
            { type: "text-start", id: "answer" },
            { type: "text-delta", id: "answer", delta: output },
            { type: "text-end", id: "answer" },
          ]
        : [output]
      return {
        stream: convertArrayToReadableStream([
          { type: "stream-start", warnings: [] },
          ...parts,
          {
            type: "finish",
            finishReason: { unified: text ? "stop" : "tool-calls" },
            usage,
          },
        ]),
      }
    },
  })
}

function snapshot(projectId, source) {
  return {
    projectId,
    id: randomUUID(),
    requestId: randomUUID(),
    parentId: null,
    files: source,
    summary: "看板",
    createdAt: new Date().toISOString(),
  }
}

function setup(...outputs) {
  const owner = { userId: USER_A, projectId: randomUUID() }
  const current = snapshot(owner.projectId, files)
  const project = {
    id: owner.projectId,
    userId: owner.userId,
    currentVersionId: current.id,
  }
  const versions = [current]
  const messages = []
  function addParent(source = olderFiles) {
    const parent = snapshot(project.id, source)
    current.parentId = parent.id
    versions.unshift(parent)
    return parent
  }
  const tx = {
    findProject: (id, uid) =>
      id === project.id && uid === project.userId ? project : null,
    findVersionInProject: (id, versionId) =>
      versions.find((v) => v.projectId === id && v.id === versionId) ?? null,
    lockAssistantMessage: (id, requestId) =>
      messages.find(
        (m) =>
          m.projectId === id &&
          m.requestId === requestId &&
          m.role === "assistant"
      ),
    recentMessages: () => messages.slice(-4).map(toPublicMessage),
    insertMessage(input) {
      const row = { ...input, id: randomUUID(), createdAt: new Date() }
      messages.push(row)
      return row
    },
    updateMessage(input) {
      return Object.assign(
        messages.find((m) => m.id === input.id),
        input
      )
    },
    insertVersion(input) {
      const row = { ...input, id: randomUUID(), createdAt: new Date() }
      versions.push(row)
      return row
    },
    conditionalUpdateCurrentVersion({
      projectId,
      userId,
      expectedCurrentVersionId,
      nextVersionId,
      nextTitle,
    }) {
      if (
        projectId !== project.id ||
        userId !== project.userId ||
        project.currentVersionId !== expectedCurrentVersionId
      )
        return false
      project.currentVersionId = nextVersionId
      if (nextTitle !== undefined) {
        project.title = nextTitle
      }
      return true
    },
  }
  const service = createVersionsService({
    repo: {
      ...tx,
      findAssistantMessage: tx.lockAssistantMessage,
      withTransaction(fn, scope) {
        const busy =
          scope?.projectId === owner.projectId &&
          messages.some((m) => ["generating", "repairing"].includes(m.status))
        return fn(tx, busy)
      },
    },
  })
  const model = mock(outputs)
  const request = {
    projectId: project.id,
    baseVersionId: current.id,
    requestId: randomUUID(),
  }
  const post = (operation, payload) =>
    handleChatPost(
      new Request("https://demo.test/api/chat", {
        method: "POST",
        headers: {
          origin: "https://demo.test",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      }),
      operation,
      {
        model,
        service,
        resolveSession: async () => ({
          ok: true,
          user: { id: USER_A, email: "a@test.local", name: "User A" },
        }),
      }
    )
  const chat = (input) =>
    post("chat", { ...request, message: "给看板添加标题搜索", ...input })
  const repair = (ref, diagnostic) =>
    post("repair", { ...ref, projectId: project.id, diagnostic })
  const confirm = (ref) =>
    service.confirmCandidate({ ...owner, ref, outcome: "ready" })
  const select = (name) => {
    const parsed = parseAndInstrument(jsx, current.id, {
      includeComponents: true,
    })
    const { id, start, end } = parsed.componentIndex.find(
      (c) => c.name === name
    )
    return {
      kind: "component",
      scope: "all-matching",
      sourceKey: current.id,
      componentName: name,
      componentId: id,
      start,
      end,
      originalSource: jsx.slice(start, end),
    }
  }
  return {
    owner,
    request,
    current,
    project,
    versions,
    messages,
    addParent,
    service,
    model,
    chat,
    repair,
    confirm,
    select,
  }
}

async function stream(response) {
  const raw = await response.text()
  assert.match(
    response.headers.get("content-type"),
    /text\/event-stream/,
    raw.slice(0, 300)
  )
  const events = raw
    .split("\n")
    .filter((line) => line.startsWith("data: {"))
    .map((line) => JSON.parse(line.slice(6)))
  return {
    candidate: events.find((e) => e.type === "data-proposal")?.data,
    status: events.at(-2).data,
    tools: events
      .filter((e) => e.type === "data-tool" && e.data.state === "done")
      .map((e) => e.data.toolName),
    text: events
      .filter((e) => e.type === "text-delta")
      .map((e) => e.delta)
      .join(""),
  }
}

function restorePost(projectId, payload, origin = "https://demo.test", cookie) {
  return restoreRoute.options.server.handlers.POST({
    params: { id: projectId },
    request: new Request(
      `https://demo.test/api/projects/${projectId}/restore`,
      {
        method: "POST",
        headers: {
          origin,
          ...(cookie && { cookie }),
          "Content-Type": "application/json",
        },
        body: typeof payload === "string" ? payload : JSON.stringify(payload),
      }
    ),
  })
}

it("T16 restore POST rejects cross-origin requests before authentication", async () => {
  const project = randomUUID()
  const request = {
    requestId: randomUUID(),
    baseVersionId: null,
    sourceVersionId: randomUUID(),
  }
  assert.equal(
    (await restorePost(project, request, "https://other.test")).status,
    403
  )
})

it("T16 PostgreSQL serializes duplicate restore POSTs and appends one confirmed snapshot", {
  skip:
    (!process.env.DATABASE_URL || !process.env.BETTER_AUTH_SECRET?.trim()) &&
    "DATABASE_URL and BETTER_AUTH_SECRET are required",
}, async () => {
  const service = getDefaultService()
  const emails = []
  async function signUp(name) {
    const email = `restore-${randomUUID()}@test.local`
    emails.push(email)
    const response = await getAuth().api.signUpEmail({
      body: { email, password: randomUUID(), name },
      asResponse: true,
    })
    assert.ok(response.ok, `Sign-up failed with HTTP ${response.status}`)
    const cookie = response.headers
      .getSetCookie()
      .map((value) => value.split(";", 1)[0])
      .join("; ")
    assert.ok(cookie)
    return { userId: (await response.json()).user.id, cookie }
  }
  try {
    const { userId, cookie } = await signUp("Restore Owner")
    const other = await signUp("Other User")
    const { id: projectId } = await service.createProject({ userId })
    const owner = { userId, projectId }
    const save = async (baseVersionId, source) => {
      const turn = {
        ...owner,
        baseVersionId,
        requestId: randomUUID(),
        message: "看板",
      }
      const { expiresAt } = await service.beginChatTurn(turn)
      const ref = await service.stageProposal(
        { ...turn, expiresAt, attempt: 0 },
        { kind: "app", files: source, summary: "看板" }
      )
      return (
        await service.confirmCandidate({ ...owner, ref, outcome: "ready" })
      ).versionId
    }
    const sourceVersionId = await save(null, olderFiles)
    const baseVersionId = await save(sourceVersionId, files)
    const request = { sourceVersionId, baseVersionId, requestId: randomUUID() }
    const unauthorized = await restorePost(projectId, request)
    assert.equal(unauthorized.status, 401)
    assert.equal((await unauthorized.json()).error.code, "UNAUTHORIZED")
    for (const [id, payload, code] of [
      ["bad", request, "INVALID_PROJECT_ID"],
      [projectId, "{", "INVALID_JSON"],
      [projectId, " ".repeat(5000), "REQUEST_TOO_LARGE"],
      [projectId, { ...request, files }, "INVALID_REQUEST_BODY"],
    ]) {
      const response = await restorePost(id, payload, undefined, cookie)
      assert.equal(response.status, 400)
      assert.equal((await response.json()).error.code, code)
    }
    const forbidden = await restorePost(
      projectId,
      request,
      undefined,
      other.cookie
    )
    assert.equal(forbidden.status, 404)
    assert.equal((await forbidden.json()).error.code, "PROJECT_NOT_FOUND")
    const restore = () => restorePost(projectId, request, undefined, cookie)
    const [first, replay] = await Promise.all([restore(), restore()])
    assert.equal(first.status, 200)
    assert.equal(replay.status, 200)
    const result = await first.json()
    assert.deepEqual(await replay.json(), result)
    assert.deepEqual(result.proposal.files, olderFiles)
    const { versionId } = await service.confirmCandidate({
      ...owner,
      ref: result.ref,
      outcome: "ready",
    })
    const detail = await service.getProjectDetail(owner)
    assert.equal(detail.project.currentVersionId, versionId)
    assert.equal(detail.version.parentId, baseVersionId)
    assert.deepEqual(detail.version.files, olderFiles)
    assert.equal(detail.versions.length, 3)
    assert.equal(detail.messages.length, 6)
  } finally {
    try {
      await getDb().delete(user).where(inArray(user.email, emails))
    } finally {
      await getPool().end()
    }
  }
})

it("T16 stages a replayable restore, then appends a child of the current version without rewriting history", async () => {
  const s = setup()
  const source = s.addParent()
  const before = structuredClone(s.versions)
  const input = { ...s.owner, ...s.request, sourceVersionId: source.id }
  const first = await s.service.createRestoreProposal(input)
  assert.deepEqual(first.proposal, {
    kind: "app",
    files: source.files,
    summary: `恢复至历史版本 ${source.id.slice(0, 8)}`,
  })
  assert.equal(first.sourceVersionId, source.id)
  assert.equal(first.ref.attempt, 0)
  assert.equal(first.ref.baseVersionId, s.current.id)
  assert.equal(first.assistantMessage.status, "pending")
  assert.doesNotMatch(
    JSON.stringify(first.assistantMessage),
    /execution|inputHash|function App/
  )
  assert.deepEqual(await s.service.createRestoreProposal(input), first)
  await assert.rejects(
    s.service.createRestoreProposal({
      ...input,
      sourceVersionId: s.current.id,
    }),
    { statusCode: 409, code: "REQUEST_CONFLICT" }
  )
  assert.deepEqual(
    s.messages.map((m) => m.role),
    ["user", "assistant"]
  )
  assert.equal(s.messages[1].parts.execution.origin, "restore")
  assert.equal(s.project.currentVersionId, s.current.id)
  assert.deepEqual(s.versions, before)
  const saved = await s.confirm(first.ref)
  assert.equal(saved.status, "saved")
  assert.notEqual(saved.versionId, source.id)
  assert.equal(s.project.currentVersionId, saved.versionId)
  assert.equal(s.versions.at(-1).parentId, s.current.id)
  assert.deepEqual(s.versions.at(-1).files, source.files)
  assert.equal((await s.confirm(first.ref)).idempotent, true)
  assert.deepEqual(s.versions.slice(0, -1), before)
  assert.equal(s.versions.length, 3)
})

it("T16 rejects forged restore bodies, foreign sources, stale bases and competing generation", async () => {
  const s = setup()
  const source = s.addParent()
  const { requestId, baseVersionId } = s.request
  const body = { requestId, baseVersionId, sourceVersionId: source.id }
  assert.deepEqual(restoreBodySchema.parse(body), body)
  assert.ok(
    restoreBodySchema.safeParse({ ...body, baseVersionId: null }).success
  )
  for (const extra of [
    { files },
    { sourceVersionId: "bad" },
    { baseVersionId: "bad" },
    { requestId: "bad" },
  ])
    assert.equal(
      restoreBodySchema.safeParse({ ...body, ...extra }).success,
      false
    )
  const restore = (patch = {}) =>
    s.service.createRestoreProposal({ ...s.owner, ...body, ...patch })
  const foreign = snapshot(randomUUID(), olderFiles)
  s.versions.push(foreign)
  await assert.rejects(restore({ projectId: randomUUID() }), {
    statusCode: 404,
    code: "PROJECT_NOT_FOUND",
  })
  await assert.rejects(restore({ sourceVersionId: foreign.id }), {
    statusCode: 404,
    code: "VERSION_NOT_FOUND",
  })
  await assert.rejects(restore({ baseVersionId: source.id }), {
    statusCode: 409,
    code: "VERSION_CONFLICT",
  })
  assert.equal(s.messages.length, 0)
  await s.service.beginChatTurn({
    ...s.owner,
    baseVersionId,
    requestId: randomUUID(),
    message: "修改看板",
  })
  await assert.rejects(restore(), { statusCode: 429, code: "PROJECT_BUSY" })
  assert.equal(s.messages.length, 2)
})

it("T16 refuses repair on a restored snapshot before any model access", async () => {
  const s = setup()
  const { ref } = await s.service.createRestoreProposal({
    ...s.owner,
    ...s.request,
    sourceVersionId: s.addParent().id,
  })
  const result = await s.service.claimRepairSlot({
    ...s.owner,
    incoming: ref,
    diagnostic: render,
    ensureModel: assert.fail,
  })
  assert.deepEqual(result, {
    action: "stop",
    stopReason: "RESTORE_NOT_REPAIRABLE",
  })
  assert.equal(s.messages.at(-1).status, "failed")
  assert.equal(s.messages.at(-1).parts.execution.proposal, undefined)
  assert.equal((await s.confirm(ref)).status, "conflict")
  assert.equal(s.project.currentVersionId, s.current.id)
})

it("T20 previews and saves only the BoardPage body with its original UTF-16 header, siblings and CSS", async () => {
  const s = setup(call("readComponent"), editBoard(search))
  const selection = s.select("BoardPage")
  assert.equal(selection.originalSource, header + body)
  const { candidate, tools, status } = await stream(await s.chat({ selection }))
  assert.equal(status.status, "pending")
  assert.deepEqual(tools, ["readComponent", "editComponent"])
  assert.deepEqual(s.model.doStreamCalls.map(toolNames), [
    ["readComponent"],
    ["editComponent"],
  ])
  const prompt = context(s.model.doStreamCalls[0])
  assert.deepEqual(prompt.componentContext.props, ["tasks", "onOpen"])
  assert.deepEqual(prompt.componentContext.callbacks, ["onOpen"])
  assert.deepEqual(prompt.componentContext.dependencies, ["TaskCard"])
  assert.equal(prompt.parentVersionDiff, undefined)
  const toolInput = JSON.stringify(
    s.model.doStreamCalls[1].prompt.filter((m) => m.role === "tool")
  )
  assert.match(toolInput, /function BoardPage/)
  assert.doesNotMatch(
    toolInput,
    /function TaskCard|function TaskDetailPage|function App|color: red/
  )
  assert.equal(candidate.proposal.replacementSource, header + search)
  const expected = { ...files, "App.jsx": jsx.replace(body, search) }
  assert.deepEqual(
    buildCandidateFiles(files, s.current.id, candidate.proposal),
    expected
  )
  assert.deepEqual((await s.confirm(candidate.ref)).files, expected)
})

it("T21/T22 refuse unconfirmed, root, stale, partial and forged component selections before inference", async () => {
  const s = setup()
  const card = s.select("TaskCard")
  const stale = s.addParent(files)
  for (const [selection, status, code] of [
    [{ ...card, scope: "single" }, 400, "INVALID_REQUEST_BODY"],
    [s.select("App"), 422, "ROOT_COMPONENT_NOT_EDITABLE"],
    [{ ...card, sourceKey: stale.id }, 409, "STALE_SELECTION"],
    [
      {
        ...card,
        end: card.end - 1,
        originalSource: card.originalSource.slice(0, -1),
      },
      409,
      "SELECTION_BOUNDS_MISMATCH",
    ],
    [{ ...card, originalSource: "forged" }, 409, "SELECTION_SOURCE_MISMATCH"],
  ]) {
    const response = await s.chat({ selection })
    assert.equal(response.status, status)
    assert.equal((await response.json()).error.code, code)
  }
  assert.equal(s.model.doGenerateCalls.length, 0)
  assert.equal(s.model.doStreamCalls.length, 0)
  assert.equal(s.messages.length, 0)
  const ref = {
    requestId: s.request.requestId,
    baseVersionId: s.current.id,
    attempt: 0,
    candidateId: randomUUID(),
    outcome: "ready",
  }
  assert.ok(confirmVersionBodySchema.safeParse(ref).success)
  assert.equal(
    confirmVersionBodySchema.safeParse({ ...ref, files }).success,
    false
  )
})

it("T21 rejects out-of-scope TaskCard replacements without a global fallback", async () => {
  for (const source of [
    "function Renamed({ task, onOpen }) { return null }",
    "function TaskCard({ task, onOpen }) { return null } function Extra() {}",
    "function TaskCard({ task }) { return null }",
    "function TaskCard({ task, onOpen }) { fetch('/'); return null }",
    'function TaskCard({ task, onOpen }) { useAppState("filters", []); return null }',
  ]) {
    const s = setup(call("readComponent"), edit(source))
    const result = await stream(
      await s.chat({ selection: s.select("TaskCard") })
    )
    assert.equal(result.status.status, "failed")
    assert.equal(result.candidate, undefined)
    assert.equal(context(s.model.doStreamCalls[0]).scope, "all-matching")
    assert.deepEqual(s.model.doStreamCalls.map(toolNames), [
      ["readComponent"],
      ["editComponent"],
    ])
    assert.equal(s.versions.length, 1)
  }
})

it("T33 reading the global directory never grants a component binding or write permission", async () => {
  for (const readOnly of [true, false]) {
    const s = setup(call("listComponents"), editBoard(search))
    const message = readOnly ? "列出所有组件" : "先查看组件目录，再更新看板"
    const result = await stream(await s.chat({ message, readOnly }))
    assert.equal(result.status.status, "failed")
    assert.equal(result.candidate, undefined)
    assert.deepEqual(result.tools, ["listComponents"])
    assert.deepEqual(s.model.doStreamCalls.map(toolNames), [
      ["listComponents", "readApp"],
      ["readApp"],
    ])
    const listing = JSON.stringify(
      s.model.doStreamCalls[1].prompt.filter((m) => m.role === "tool")
    )
    assert.match(listing, /BoardPage/)
    assert.match(listing, /startLine/)
    assert.doesNotMatch(listing, /function TaskCard/)
    assert.equal(s.versions.length, 1)
  }
})

it("T33 attributes the expanded UTF-16 declaration, repairs once, and rejects sibling diagnostics", async () => {
  for (const [inside, error] of [
    [false, render],
    [true, render],
    [true, { ...render, phase: "compile", code: "JSX_PARSE" }],
  ]) {
    const broken = search.replace("</main>", "📌{badCount}</main>")
    const s = setup(call("readComponent"), editBoard(broken), editBoard(search))
    const selection = s.select("BoardPage")
    const first = (await stream(await s.chat({ selection }))).candidate
    const candidateJsx = buildCandidateFiles(
      files,
      s.current.id,
      first.proposal
    )["App.jsx"]
    const offset = candidateJsx.indexOf(
      inside ? "badCount" : "function TaskDetailPage"
    )
    assert.ok(offset > selection.end)
    const diagnostic = {
      ...error,
      ...offsetToLineColumn(candidateJsx, offset),
    }
    const response = await s.repair(first.ref, diagnostic)
    if (!inside) {
      assert.equal((await response.json()).stopReason, "OUT_OF_SCOPE_ERROR")
      assert.equal(s.model.doStreamCalls.length, 2)
      continue
    }
    const { tools, candidate } = await stream(response)
    assert.deepEqual(tools, ["getDiagnostics", "editComponent"])
    assert.deepEqual(toolNames(s.model.doStreamCalls.at(-1)), ["editComponent"])
    const prompt = context(s.model.doStreamCalls.at(-1))
    assert.equal(prompt.failedChange, header + broken)
    assert.equal(prompt.originalComponent, header + body)
    assert.equal(prompt.diagnostic.code, error.code)
    if (error === render) assert.match(prompt.diagnostic.message, /badCount/)
    assert.doesNotMatch(
      JSON.stringify(prompt),
      /function TaskCard|function App|color: red/
    )
    assert.equal(candidate.ref.attempt, 1)
    assert.notEqual(candidate.ref.candidateId, first.ref.candidateId)
    assert.equal((await s.repair(candidate.ref, diagnostic)).status, 400)
    assert.equal((await s.confirm(first.ref)).status, "conflict")
    assert.deepEqual((await s.confirm(candidate.ref)).files, {
      ...files,
      "App.jsx": jsx.replace(body, search),
    })
    assert.equal(s.versions.length, 2)
    assert.equal(s.model.doGenerateCalls.length, 1)
    assert.equal(s.model.doStreamCalls.length, 3)
  }
})

it("T34 compares source slices by name and falls back to file-level facts for unclassifiable changes", () => {
  const s = setup()
  const parent = s.addParent({ ...files, "App.jsx": "function App( {" })
  for (const source of [
    parent.files["App.jsx"],
    `const helper = 1\r\n${jsx}`,
  ]) {
    const diff = computeVersionDiffSummary(s.current, {
      ...parent,
      files: { ...files, "App.jsx": source },
    })
    assert.ok(diff.jsxChanged)
    assert.equal(diff.cssChanged, false)
    assert.deepEqual(
      [diff.addedComponents, diff.removedComponents, diff.modifiedComponents],
      [[], [], []]
    )
    assert.match(diff.summaryText, /App.jsx 已修改/)
    assert.doesNotMatch(diff.summaryText, /组件/)
  }
})

it("T34 read-only answers use the actual same-project parent or explicitly report that comparison is unavailable", async () => {
  for (const mode of ["parent", "first", "foreign"]) {
    const s = setup((options) => context(options).parentVersionDiff.summaryText)
    if (mode !== "first") {
      const parent = s.addParent({
        "App.jsx": jsx
          .replace(body, search)
          .replace("function TaskDetailPage", "function OldPage"),
        "styles.css": "main { color: blue }",
      })
      if (mode === "foreign") parent.projectId = randomUUID()
    }
    const before = structuredClone(s.versions)
    const result = await stream(
      await s.chat({ message: "刚才改了什么？", readOnly: true })
    )
    assert.equal(result.status.status, "answered")
    assert.equal(result.candidate, undefined)
    assert.deepEqual(result.tools, [])
    assert.deepEqual(s.versions, before)
    assert.equal(s.project.currentVersionId, s.current.id)
    assert.equal(s.model.doGenerateCalls.length, 0)
    const [options] = s.model.doStreamCalls
    assert.deepEqual(toolNames(options), ["listComponents", "readApp"])
    const diff = context(options).parentVersionDiff
    assert.equal(diff.currentVersionId, s.current.id)
    assert.equal(result.text, diff.summaryText)
    if (mode === "parent") {
      assert.equal(diff.parentVersionId, s.current.parentId)
      assert.ok(diff.hasParent && diff.jsxChanged && diff.cssChanged)
      assert.deepEqual(diff.addedComponents, ["TaskDetailPage"])
      assert.deepEqual(diff.removedComponents, ["OldPage"])
      assert.deepEqual(diff.modifiedComponents, ["BoardPage"])
      assert.match(
        result.text,
        /TaskDetailPage.*OldPage.*BoardPage.*styles.css 已修改/
      )
    } else {
      assert.equal(diff.hasParent, false)
      assert.equal(diff.parentVersionId, null)
      assert.equal(diff.jsxChanged || diff.cssChanged, false)
      assert.doesNotMatch(JSON.stringify(diff), /OldPage|BoardPage/)
      if (mode === "first")
        assert.equal(
          result.text,
          "当前版本是首个版本，没有可比较的上一个父版本。"
        )
      else assert.match(result.text, /未找到同一项目的父版本/)
    }
  }
})
