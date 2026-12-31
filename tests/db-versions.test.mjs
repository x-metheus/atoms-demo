import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { readdirSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, it } from "node:test"
import {
  assertSameOrigin,
  deriveVisitorScope,
  formatVisitorCookie,
  getVisitorCookieSecret,
  isRequestSecure,
  requireExistingVisitor,
  resolveVisitor,
  signVisitorId,
  VISITOR_COOKIE_NAME,
  verifyVisitorToken,
} from "../src/db/auth.server.ts"
import {
  DatabaseNotConfiguredError,
  normalizeDatabaseUrl,
} from "../src/db/client.server.ts"
import {
  computeInputHash,
  confirmVersionBodySchema,
  createProjectBodySchema,
  createVersionsService,
  mapErrorToResponse,
  materializeProposalFiles,
  ProposalValidationError,
  patchRange,
  pruneExecutionOnTerminal,
  repairDecision,
  toPublicMessage,
  VersionsServiceError,
} from "../src/db/versions.server.ts"

const TEST_SECRET = "test-visitor-cookie-secret-0123456789abcdef"

const SAMPLE_APP_JSX = `function Header() {
  return <h1>Task Board</h1>
}

function App() {
  return (
    <main className="app">
      <Header />
      <button className="cta">Add Task</button>
    </main>
  )
}
`

const SAMPLE_STYLES_CSS = `.app { padding: 24px; font-family: sans-serif; }\n.cta { border-radius: 8px; }\n`

const SAMPLE_SEED = {
  id: "board",
  title: "项目任务看板（预置示例）",
  summary: "预置三栏任务看板示例。",
  prompt: "创建三栏任务看板。",
  files: {
    "App.jsx": SAMPLE_APP_JSX,
    "styles.css": SAMPLE_STYLES_CSS,
  },
}

/**
 * Transactional in-memory VersionsRepository with rollback semantics and
 * serialized row locks on (projectId, requestId) assistant messages.
 */
function createInMemoryRepository() {
  let state = {
    projects: new Map(),
    versions: new Map(),
    messages: new Map(),
  }

  let clockSeq = 0
  const nextDate = () => new Date(Date.UTC(2026, 0, 1, 0, 0, ++clockSeq))

  // Serialize transactions to mirror PostgreSQL row locking & MVCC commits
  let txChain = Promise.resolve()

  function cloneState(src) {
    return {
      projects: new Map(
        Array.from(src.projects.entries(), ([k, v]) => [k, structuredClone(v)])
      ),
      versions: new Map(
        Array.from(src.versions.entries(), ([k, v]) => [k, structuredClone(v)])
      ),
      messages: new Map(
        Array.from(src.messages.entries(), ([k, v]) => [k, structuredClone(v)])
      ),
    }
  }

  function makeTx(draft) {
    return {
      async insertProject(input) {
        const now = nextDate()
        const row = {
          id: randomUUID(),
          visitorId: input.visitorId,
          title: input.title,
          currentVersionId: input.currentVersionId,
          createdAt: now,
          updatedAt: now,
        }
        draft.projects.set(row.id, row)
        return structuredClone(row)
      },

      async findProjectForVisitor(projectId, visitorId) {
        const row = draft.projects.get(projectId)
        if (!row || row.visitorId !== visitorId) {
          return null
        }
        return structuredClone(row)
      },

      async setProjectCurrentVersion(projectId, versionId) {
        const row = draft.projects.get(projectId)
        if (!row) {
          throw new Error("Project not found")
        }
        row.currentVersionId = versionId
        row.updatedAt = nextDate()
        return structuredClone(row)
      },

      async conditionalUpdateCurrentVersion(input) {
        const row = draft.projects.get(input.projectId)
        if (
          !row ||
          row.visitorId !== input.visitorId ||
          row.currentVersionId !== input.expectedCurrentVersionId
        ) {
          return false
        }
        row.currentVersionId = input.nextVersionId
        row.updatedAt = nextDate()
        return true
      },

      async insertVersion(input) {
        for (const existing of draft.versions.values()) {
          if (
            existing.projectId === input.projectId &&
            existing.requestId === input.requestId
          ) {
            throw new Error("unique violation: versions_project_request_uidx")
          }
        }
        const row = {
          id: randomUUID(),
          projectId: input.projectId,
          parentId: input.parentId,
          requestId: input.requestId,
          files: structuredClone(input.files),
          summary: input.summary,
          createdAt: nextDate(),
        }
        draft.versions.set(row.id, row)
        return structuredClone(row)
      },

      async findVersionInProject(projectId, versionId) {
        const row = draft.versions.get(versionId)
        if (!row || row.projectId !== projectId) {
          return null
        }
        return structuredClone(row)
      },

      async insertMessage(input) {
        for (const existing of draft.messages.values()) {
          if (
            existing.projectId === input.projectId &&
            existing.requestId === input.requestId &&
            existing.role === input.role
          ) {
            throw new Error(
              "unique violation: messages_project_request_role_uidx"
            )
          }
        }
        const row = {
          id: randomUUID(),
          projectId: input.projectId,
          requestId: input.requestId,
          role: input.role,
          parts: structuredClone(input.parts),
          status: input.status,
          versionId: input.versionId,
          createdAt: nextDate(),
        }
        draft.messages.set(row.id, row)
        return structuredClone(row)
      },

      async lockAssistantMessage(projectId, requestId) {
        for (const row of draft.messages.values()) {
          if (
            row.projectId === projectId &&
            row.requestId === requestId &&
            row.role === "assistant"
          ) {
            return structuredClone(row)
          }
        }
        return null
      },

      async updateMessage(input) {
        const row = draft.messages.get(input.id)
        if (!row) {
          throw new Error("Message not found")
        }
        row.status = input.status
        row.parts = structuredClone(input.parts)
        if (input.versionId !== undefined) {
          row.versionId = input.versionId
        }
        return structuredClone(row)
      },
    }
  }

  const repo = {
    get _state() {
      return state
    },

    seedMessage(row) {
      const full = {
        id: row.id ?? randomUUID(),
        projectId: row.projectId,
        requestId: row.requestId,
        role: row.role,
        parts: structuredClone(row.parts),
        status: row.status,
        versionId: row.versionId ?? null,
        createdAt: row.createdAt ?? nextDate(),
      }
      state.messages.set(full.id, full)
      return structuredClone(full)
    },

    seedVersion(row) {
      const full = {
        id: row.id ?? randomUUID(),
        projectId: row.projectId,
        parentId: row.parentId ?? null,
        requestId: row.requestId ?? randomUUID(),
        files: structuredClone(row.files),
        summary: row.summary,
        createdAt: row.createdAt ?? nextDate(),
      }
      state.versions.set(full.id, full)
      return structuredClone(full)
    },

    setProjectVersionDirect(projectId, versionId) {
      const proj = state.projects.get(projectId)
      if (!proj) {
        throw new Error("Project not found")
      }
      proj.currentVersionId = versionId
      proj.updatedAt = nextDate()
    },

    async withTransaction(fn) {
      let result
      const run = txChain.then(async () => {
        const draft = cloneState(state)
        const tx = makeTx(draft)
        result = await fn(tx)
        state = draft
      })
      txChain = run.catch(() => {})
      await run
      return result
    },

    async listProjects(input) {
      let rows = Array.from(state.projects.values()).filter(
        (p) => p.visitorId === input.visitorId
      )
      rows.sort((a, b) => {
        const diff = b.updatedAt.getTime() - a.updatedAt.getTime()
        if (diff !== 0) {
          return diff
        }
        return b.id.localeCompare(a.id)
      })
      if (input.cursor) {
        const cursorMs = input.cursor.updatedAt.getTime()
        rows = rows.filter((p) => {
          const ms = p.updatedAt.getTime()
          return ms < cursorMs || (ms === cursorMs && p.id < input.cursor.id)
        })
      }
      return rows.slice(0, input.limit).map((r) => structuredClone(r))
    },

    async findProjectForVisitor(projectId, visitorId) {
      const row = state.projects.get(projectId)
      if (!row || row.visitorId !== visitorId) {
        return null
      }
      return structuredClone(row)
    },

    async listVersionSummaries(projectId) {
      return Array.from(state.versions.values())
        .filter((v) => v.projectId === projectId)
        .sort((a, b) => {
          const diff = b.createdAt.getTime() - a.createdAt.getTime()
          return diff !== 0 ? diff : b.id.localeCompare(a.id)
        })
        .map(({ files: _files, ...summary }) => structuredClone(summary))
    },

    async findVersionInProject(projectId, versionId) {
      const row = state.versions.get(versionId)
      if (!row || row.projectId !== projectId) {
        return null
      }
      return structuredClone(row)
    },

    async listMessages(projectId) {
      return Array.from(state.messages.values())
        .filter((m) => m.projectId === projectId)
        .sort((a, b) => {
          const diff = a.createdAt.getTime() - b.createdAt.getTime()
          if (diff !== 0) {
            return diff
          }
          if (a.role !== b.role) {
            return a.role === "user" ? -1 : 1
          }
          return a.id.localeCompare(b.id)
        })
        .map((r) => structuredClone(r))
    },

    async findAssistantMessage(projectId, requestId) {
      for (const row of state.messages.values()) {
        if (
          row.projectId === projectId &&
          row.requestId === requestId &&
          row.role === "assistant"
        ) {
          return structuredClone(row)
        }
      }
      return null
    },

    async markInflightMessageTimedOut(input) {
      const row = state.messages.get(input.id)
      if (!row || (row.status !== "generating" && row.status !== "repairing")) {
        return null
      }
      row.status = "failed"
      row.parts = structuredClone(input.parts)
      return structuredClone(row)
    },
  }

  return repo
}

describe("auth.server: signed visitor cookie & scope", () => {
  it("mints, verifies, and rejects tampered/malformed/wrong-secret tokens", () => {
    const visitorId = randomUUID()
    const token = signVisitorId(visitorId, TEST_SECRET)

    assert.equal(verifyVisitorToken(token, TEST_SECRET), visitorId)
    assert.equal(verifyVisitorToken(token, "different-secret"), null)
    assert.equal(verifyVisitorToken("", TEST_SECRET), null)
    assert.equal(verifyVisitorToken(visitorId, TEST_SECRET), null)
    assert.equal(verifyVisitorToken(`${token}.extra`, TEST_SECRET), null)
    assert.equal(
      verifyVisitorToken(`not-a-uuid.${token.split(".")[1]}`, TEST_SECRET),
      null
    )

    // Flip one character in signature
    const [idPart, sigPart] = token.split(".")
    const tamperedSig = (sigPart[0] === "A" ? "B" : "A") + sigPart.slice(1)
    assert.equal(
      verifyVisitorToken(`${idPart}.${tamperedSig}`, TEST_SECRET),
      null
    )

    // Tamper visitorId while keeping old signature
    assert.equal(
      verifyVisitorToken(`${randomUUID()}.${sigPart}`, TEST_SECRET),
      null
    )
  })

  it("derives deterministic non-secret 16-hex visitorScope", () => {
    const vid1 = randomUUID()
    const vid2 = randomUUID()
    const scope1a = deriveVisitorScope(vid1, TEST_SECRET)
    const scope1b = deriveVisitorScope(vid1, TEST_SECRET)
    const scope2 = deriveVisitorScope(vid2, TEST_SECRET)
    const scopeOtherSecret = deriveVisitorScope(vid1, "other-secret")

    assert.equal(scope1a, scope1b)
    assert.match(scope1a, /^[0-9a-f]{16}$/)
    assert.notEqual(scope1a, scope2)
    assert.notEqual(scope1a, scopeOtherSecret)
    assert.notEqual(scope1a, vid1)
  })

  it("formats HttpOnly SameSite=Lax cookies and detects secure requests", () => {
    const token = signVisitorId(randomUUID(), TEST_SECRET)
    const insecureCookie = formatVisitorCookie(token, false)
    assert.equal(
      insecureCookie,
      `${VISITOR_COOKIE_NAME}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=15552000`
    )
    assert.ok(!insecureCookie.includes("Secure"))

    const secureCookie = formatVisitorCookie(token, true)
    assert.ok(secureCookie.endsWith("; Secure"))

    assert.equal(
      isRequestSecure(new Request("http://localhost:3000/api/projects")),
      false
    )
    assert.equal(
      isRequestSecure(new Request("https://atoms.example.com/api/projects")),
      true
    )
    assert.equal(
      isRequestSecure(
        new Request("http://127.0.0.1:3000/api/projects", {
          headers: { "x-forwarded-proto": "https, http" },
        })
      ),
      true
    )
  })

  it("resolves existing vs new visitors cleanly", () => {
    const firstReq = new Request("http://localhost:3000/api/projects")
    const first = resolveVisitor(firstReq, { secret: TEST_SECRET })
    assert.equal(first.isNew, true)
    assert.ok(first.setCookieHeader?.startsWith(`${VISITOR_COOKIE_NAME}=`))
    assert.equal(
      requireExistingVisitor(firstReq, { secret: TEST_SECRET }),
      null
    )

    const cookiePair = first.setCookieHeader.split(";")[0]
    const secondReq = new Request("http://localhost:3000/api/projects", {
      headers: { cookie: cookiePair },
    })
    const second = resolveVisitor(secondReq, { secret: TEST_SECRET })
    assert.equal(second.isNew, false)
    assert.equal(second.visitorId, first.visitorId)
    assert.equal(second.visitorScope, first.visitorScope)
    assert.equal(second.setCookieHeader, undefined)

    const existing = requireExistingVisitor(secondReq, { secret: TEST_SECRET })
    assert.deepEqual(existing, {
      visitorId: first.visitorId,
      visitorScope: first.visitorScope,
    })

    // Tampered cookie mints a brand-new visitor
    const tamperedReq = new Request("http://localhost:3000/api/projects", {
      headers: { cookie: `${VISITOR_COOKIE_NAME}=bad.token` },
    })
    const replaced = resolveVisitor(tamperedReq, { secret: TEST_SECRET })
    assert.equal(replaced.isNew, true)
    assert.notEqual(replaced.visitorId, first.visitorId)
  })

  it("requires VISITOR_COOKIE_SECRET in production/VERCEL environments", () => {
    const prevSecret = process.env.VISITOR_COOKIE_SECRET
    const prevNodeEnv = process.env.NODE_ENV
    const prevVercel = process.env.VERCEL
    try {
      delete process.env.VISITOR_COOKIE_SECRET
      process.env.NODE_ENV = "production"
      delete process.env.VERCEL
      assert.throws(() => getVisitorCookieSecret(), /VISITOR_COOKIE_SECRET/)

      process.env.NODE_ENV = "development"
      process.env.VERCEL = "1"
      assert.throws(() => getVisitorCookieSecret(), /VISITOR_COOKIE_SECRET/)
    } finally {
      if (prevSecret === undefined) delete process.env.VISITOR_COOKIE_SECRET
      else process.env.VISITOR_COOKIE_SECRET = prevSecret
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = prevNodeEnv
      if (prevVercel === undefined) delete process.env.VERCEL
      else process.env.VERCEL = prevVercel
    }
  })
})

describe("auth.server: assertSameOrigin", () => {
  it("allows safe methods without Origin or Referer", () => {
    for (const method of ["GET", "HEAD", "OPTIONS"]) {
      const req = new Request("http://localhost:3000/api/projects", { method })
      assert.deepEqual(assertSameOrigin(req), { ok: true })
    }
  })

  it("accepts matching Origin and rejects cross-origin, null, or missing Origin+Referer", () => {
    const okReq = new Request("http://localhost:3000/api/projects", {
      method: "POST",
      headers: { origin: "http://localhost:3000" },
    })
    assert.deepEqual(assertSameOrigin(okReq), { ok: true })

    const evilReq = new Request("http://localhost:3000/api/projects", {
      method: "POST",
      headers: { origin: "https://evil.example" },
    })
    assert.deepEqual(assertSameOrigin(evilReq), {
      ok: false,
      reason: "ORIGIN_MISMATCH",
    })

    const nullOriginReq = new Request("http://localhost:3000/api/projects", {
      method: "POST",
      headers: { origin: "null" },
    })
    assert.deepEqual(assertSameOrigin(nullOriginReq), {
      ok: false,
      reason: "ORIGIN_MISMATCH",
    })

    const missingReq = new Request("http://localhost:3000/api/projects", {
      method: "POST",
    })
    assert.deepEqual(assertSameOrigin(missingReq), {
      ok: false,
      reason: "MISSING_ORIGIN",
    })

    const refererOkReq = new Request("http://localhost:3000/api/projects", {
      method: "POST",
      headers: { referer: "http://localhost:3000/projects/123" },
    })
    assert.deepEqual(assertSameOrigin(refererOkReq), { ok: true })

    const refererBadReq = new Request("http://localhost:3000/api/projects", {
      method: "POST",
      headers: { referer: "https://evil.example/page" },
    })
    assert.deepEqual(assertSameOrigin(refererBadReq), {
      ok: false,
      reason: "REFERER_MISMATCH",
    })
  })

  it("honors Vercel X-Forwarded-Proto and X-Forwarded-Host headers", () => {
    const vercelOk = new Request("http://127.0.0.1:3000/api/projects", {
      method: "POST",
      headers: {
        "x-forwarded-proto": "https",
        "x-forwarded-host": "atoms-demo.vercel.app",
        origin: "https://atoms-demo.vercel.app",
      },
    })
    assert.deepEqual(assertSameOrigin(vercelOk), { ok: true })

    const vercelProtoMismatch = new Request(
      "http://127.0.0.1:3000/api/projects",
      {
        method: "POST",
        headers: {
          "x-forwarded-proto": "https",
          "x-forwarded-host": "atoms-demo.vercel.app",
          origin: "http://atoms-demo.vercel.app",
        },
      }
    )
    assert.deepEqual(assertSameOrigin(vercelProtoMismatch), {
      ok: false,
      reason: "ORIGIN_MISMATCH",
    })
  })
})

describe("versions.server: pure helpers", () => {
  it("computeInputHash is deterministic across key orders and detects changes", () => {
    const h1 = computeInputHash({
      z: 1,
      a: { y: "hello", x: [1, 2, { b: true, a: false }] },
      opt: undefined,
    })
    const h2 = computeInputHash({
      a: { x: [1, 2, { a: false, b: true }], y: "hello" },
      z: 1,
    })
    const hDiffOrder = computeInputHash({
      a: { x: [2, 1, { a: false, b: true }], y: "hello" },
      z: 1,
    })
    const hDiffVal = computeInputHash({
      a: { x: [1, 2, { a: true, b: true }], y: "hello" },
      z: 1,
    })

    assert.match(h1, /^[0-9a-f]{64}$/)
    assert.equal(h1, h2)
    assert.notEqual(h1, hDiffOrder)
    assert.notEqual(h1, hDiffVal)
  })

  it("repairDecision covers full status, ref, origin, attempt, budget, and scope matrix", () => {
    const baseRef = {
      requestId: randomUUID(),
      baseVersionId: randomUUID(),
      attempt: 0,
      candidateId: "cand-1",
    }

    const baseRun = {
      ...baseRef,
      status: "pending",
      origin: "generate",
      budgetAvailable: true,
    }

    // Happy path
    assert.equal(repairDecision(baseRun, baseRef, true, true), "repair")

    // All 7 statuses
    const nonPendingStatuses = [
      "generating",
      "repairing",
      "saved",
      "answered",
      "failed",
      "cancelled",
    ]
    for (const status of nonPendingStatuses) {
      assert.equal(
        repairDecision({ ...baseRun, status }, baseRef, true, true),
        "ignore",
        `status=${status} must ignore`
      )
    }

    // Single-field CandidateRef mismatches
    assert.equal(
      repairDecision(
        baseRun,
        { ...baseRef, requestId: randomUUID() },
        true,
        true
      ),
      "ignore"
    )
    assert.equal(
      repairDecision(
        baseRun,
        { ...baseRef, baseVersionId: randomUUID() },
        true,
        true
      ),
      "ignore"
    )
    assert.equal(
      repairDecision(baseRun, { ...baseRef, attempt: 1 }, true, true),
      "ignore"
    )
    assert.equal(
      repairDecision(
        baseRun,
        { ...baseRef, candidateId: "cand-2" },
        true,
        true
      ),
      "ignore"
    )

    // null vs UUID baseVersionId
    assert.equal(
      repairDecision(
        { ...baseRun, baseVersionId: null },
        { ...baseRef, baseVersionId: null },
        true,
        true
      ),
      "repair"
    )
    assert.equal(
      repairDecision(
        { ...baseRun, baseVersionId: null },
        { ...baseRef, baseVersionId: randomUUID() },
        true,
        true
      ),
      "ignore"
    )
    assert.equal(
      repairDecision(baseRun, { ...baseRef, baseVersionId: null }, true, true),
      "ignore"
    )

    // Stop conditions on matching pending candidate
    assert.equal(
      repairDecision(
        { ...baseRun, attempt: 1 },
        { ...baseRef, attempt: 1 },
        true,
        true
      ),
      "stop"
    )
    assert.equal(
      repairDecision({ ...baseRun, origin: "restore" }, baseRef, true, true),
      "stop"
    )
    assert.equal(
      repairDecision(
        { ...baseRun, budgetAvailable: false },
        baseRef,
        true,
        true
      ),
      "stop"
    )
    assert.equal(repairDecision(baseRun, baseRef, false, true), "stop")
    assert.equal(repairDecision(baseRun, baseRef, true, false), "stop")
  })

  it("toPublicMessage strips execution and pruneExecutionOnTerminal strips temporary fields", () => {
    const exec = {
      baseVersionId: null,
      inputHash: "abc123",
      origin: "generate",
      intent: "create",
      plan: ["Step 1"],
      targetKind: "app",
      attempt: 1,
      candidateId: "cand-9",
      proposal: {
        kind: "app",
        files: { "App.jsx": SAMPLE_APP_JSX, "styles.css": SAMPLE_STYLES_CSS },
        summary: "Initial app",
      },
      failedProposal: {
        kind: "app",
        files: { "App.jsx": "broken", "styles.css": "" },
        summary: "Broken attempt",
      },
      diagnostic: {
        phase: "compile",
        code: "JSX_PARSE",
        file: "App.jsx",
        line: 1,
        message: "Unexpected token",
      },
      stopReason: "DONE",
      toolNames: ["writeApp"],
      durationMs: 420,
    }

    const publicMsg = toPublicMessage({
      id: randomUUID(),
      projectId: randomUUID(),
      requestId: randomUUID(),
      role: "assistant",
      parts: {
        publicParts: [{ type: "text", text: "Done!" }],
        execution: exec,
      },
      status: "saved",
      versionId: randomUUID(),
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
    })

    assert.equal("execution" in publicMsg, false)
    assert.deepEqual(publicMsg.parts, [{ type: "text", text: "Done!" }])

    const pruned = pruneExecutionOnTerminal(exec)
    assert.equal("proposal" in pruned, false)
    assert.equal("failedProposal" in pruned, false)
    assert.equal("diagnostic" in pruned, false)
    assert.deepEqual(pruned.toolNames, ["writeApp"])
    assert.equal(pruned.attempt, 1)
    assert.equal(pruned.candidateId, "cand-9")
    assert.equal(pruned.stopReason, "DONE")
    assert.equal(pruned.durationMs, 420)
  })

  it("materializeProposalFiles validates app and element/component patches with oxc-parser", () => {
    const baseVersionId = randomUUID()
    const baseFiles = {
      "App.jsx": SAMPLE_APP_JSX,
      "styles.css": SAMPLE_STYLES_CSS,
    }

    // Valid app proposal
    const appFiles = materializeProposalFiles(
      null,
      {
        kind: "app",
        files: baseFiles,
        summary: "Create app",
      },
      null
    )
    assert.deepEqual(appFiles, baseFiles)

    // Invalid JSX in app proposal
    assert.throws(
      () =>
        materializeProposalFiles(
          null,
          {
            kind: "app",
            files: {
              "App.jsx": "function App() { return <div> }",
              "styles.css": "",
            },
            summary: "Bad app",
          },
          null
        ),
      (err) =>
        err instanceof ProposalValidationError &&
        (err.code === "REPLACE_DISABLED" || err.code === "JSX_PARSE_ERROR")
    )

    // Valid element proposal preserves styles.css byte-for-byte
    const targetSnippet = `<button className="cta">Add Task</button>`
    const start = SAMPLE_APP_JSX.indexOf(targetSnippet)
    const end = start + targetSnippet.length
    const replacement = `<button className="cta" style={{ backgroundColor: "#2563eb" }}>New Task</button>`

    const patched = materializeProposalFiles(
      baseFiles,
      {
        kind: "element",
        target: {
          baseVersionId,
          start,
          end,
          originalSource: targetSnippet,
        },
        elementId: "el-1",
        scope: "single",
        change: {
          type: "style",
          styles: { backgroundColor: "#2563eb" },
          text: "New Task",
        },
        replacementSource: replacement,
        summary: "Style CTA button",
      },
      baseVersionId
    )
    assert.ok(patched["App.jsx"].includes(replacement))
    assert.equal(patched["styles.css"], SAMPLE_STYLES_CSS)

    // Valid component proposal preserves styles.css byte-for-byte
    const headerSnippet = `function Header() {\n  return <h1>Task Board</h1>\n}`
    const headerStart = SAMPLE_APP_JSX.indexOf(headerSnippet)
    const headerEnd = headerStart + headerSnippet.length
    const compPatched = materializeProposalFiles(
      baseFiles,
      {
        kind: "component",
        target: {
          baseVersionId,
          start: headerStart,
          end: headerEnd,
          originalSource: headerSnippet,
        },
        componentId: `cmp:${headerStart}:${headerEnd}`,
        componentName: "Header",
        replacementSource: `function Header() {\n  return <h1>Project Board</h1>\n}`,
        summary: "Update header component",
      },
      baseVersionId
    )
    assert.ok(compPatched["App.jsx"].includes(`<h1>Project Board</h1>`))
    assert.equal(compPatched["styles.css"], SAMPLE_STYLES_CSS)

    // Tampered bounds rejected
    assert.throws(
      () => patchRange(SAMPLE_APP_JSX, -1, 10, "x", "y"),
      (err) =>
        err instanceof ProposalValidationError &&
        err.code === "INVALID_PATCH_BOUNDS"
    )
    assert.throws(
      () =>
        patchRange(SAMPLE_APP_JSX, start, end, "wrong original", replacement),
      (err) =>
        err instanceof ProposalValidationError &&
        err.code === "TARGET_SOURCE_MISMATCH"
    )

    // Element proposal producing invalid JSX rejected
    assert.throws(
      () =>
        materializeProposalFiles(
          baseFiles,
          {
            kind: "element",
            target: {
              baseVersionId,
              start,
              end,
              originalSource: targetSnippet,
            },
            elementId: "el-1",
            scope: "single",
            change: { type: "replace", replacementJsx: "<button>" },
            replacementSource: "<button>",
            summary: "Broken JSX",
          },
          baseVersionId
        ),
      (err) =>
        err instanceof ProposalValidationError &&
        (err.code === "REPLACE_DISABLED" || err.code === "JSX_PARSE_ERROR")
    )

    // Base version mismatch rejected
    assert.throws(
      () =>
        materializeProposalFiles(
          baseFiles,
          {
            kind: "element",
            target: {
              baseVersionId: randomUUID(),
              start,
              end,
              originalSource: targetSnippet,
            },
            elementId: "el-1",
            scope: "single",
            change: { type: "text", text: "X" },
            replacementSource: replacement,
            summary: "Mismatch",
          },
          baseVersionId
        ),
      (err) =>
        err instanceof ProposalValidationError &&
        err.code === "TARGET_VERSION_MISMATCH"
    )
  })

  it("strict API Zod schemas reject client-supplied files/source and invalid fields", () => {
    const validConfirm = {
      requestId: randomUUID(),
      baseVersionId: null,
      attempt: 0,
      candidateId: "cand-1",
      outcome: "ready",
    }
    assert.equal(confirmVersionBodySchema.safeParse(validConfirm).success, true)

    for (const extraKey of ["files", "jsx", "css", "source"]) {
      const tampered = { ...validConfirm, [extraKey]: "injected" }
      assert.equal(
        confirmVersionBodySchema.safeParse(tampered).success,
        false,
        `extra field ${extraKey} must be rejected`
      )
    }
    assert.equal(
      confirmVersionBodySchema.safeParse({ ...validConfirm, attempt: 2 })
        .success,
      false
    )

    assert.equal(createProjectBodySchema.safeParse({}).success, true)
    assert.equal(
      createProjectBodySchema.safeParse({ seedId: "board" }).success,
      true
    )
    assert.equal(
      createProjectBodySchema.safeParse({ seedId: "other" }).success,
      false
    )
    assert.equal(
      createProjectBodySchema.safeParse({ title: "   " }).success,
      false
    )
    assert.equal(
      createProjectBodySchema.safeParse({ title: "a".repeat(121) }).success,
      false
    )
    assert.equal(
      createProjectBodySchema.safeParse({ title: "OK", files: {} }).success,
      false
    )
  })
})

describe("versions.server: transactional service scenarios (T10/T11/T13/T29/T30)", () => {
  function setupService(nowFn) {
    const repo = createInMemoryRepository()
    const service = createVersionsService({
      repo,
      getSeed: (seedId) => (seedId === "board" ? SAMPLE_SEED : null),
      now: nowFn,
    })
    return { repo, service }
  }

  it("creates blank and seeded projects, lists with pagination, and enforces visitor isolation", async () => {
    const { service } = setupService()
    const visitorA = randomUUID()
    const visitorB = randomUUID()

    const blank = await service.createProject({
      visitorId: visitorA,
      title: "  Blank Workspace  ",
    })
    assert.equal(blank.title, "Blank Workspace")
    assert.equal(blank.currentVersionId, null)

    const seeded = await service.createProject({
      visitorId: visitorA,
      seedId: "board",
    })
    assert.equal(seeded.title, SAMPLE_SEED.title)
    assert.ok(seeded.currentVersionId)

    await assert.rejects(
      () => service.createProject({ visitorId: visitorA, seedId: "unknown" }),
      (err) =>
        err instanceof VersionsServiceError &&
        err.statusCode === 400 &&
        err.code === "INVALID_SEED_ID"
    )

    // Visitor A sees 2 projects newest first with cursor pagination
    const page1 = await service.listProjects({ visitorId: visitorA, limit: 1 })
    assert.equal(page1.projects.length, 1)
    assert.equal(page1.projects[0].id, seeded.id)
    assert.ok(page1.nextCursor)

    const page2 = await service.listProjects({
      visitorId: visitorA,
      limit: 1,
      cursor: page1.nextCursor,
    })
    assert.equal(page2.projects.length, 1)
    assert.equal(page2.projects[0].id, blank.id)
    assert.equal(page2.nextCursor, null)

    // Visitor B cannot see Visitor A's projects
    const listB = await service.listProjects({ visitorId: visitorB })
    assert.equal(listB.projects.length, 0)
    assert.equal(
      await service.getProjectDetail({
        visitorId: visitorB,
        projectId: seeded.id,
      }),
      null
    )

    // Detail returns clean version files, strips files from version summaries, strips execution from messages
    const detail = await service.getProjectDetail({
      visitorId: visitorA,
      projectId: seeded.id,
    })
    assert.ok(detail)
    assert.deepEqual(detail.version?.files, SAMPLE_SEED.files)
    assert.equal(detail.versions.length, 1)
    assert.equal("files" in detail.versions[0], false)
    assert.equal(detail.messages.length, 2)
    assert.equal(detail.messages[0].role, "user")
    assert.equal(detail.messages[1].role, "assistant")
    assert.equal("execution" in detail.messages[1], false)

    // Cross-project versionId is rejected with 404
    await assert.rejects(
      () =>
        service.getProjectDetail({
          visitorId: visitorA,
          projectId: blank.id,
          versionId: seeded.currentVersionId,
        }),
      (err) =>
        err instanceof VersionsServiceError &&
        err.statusCode === 404 &&
        err.code === "VERSION_NOT_FOUND"
    )
  })

  it("handles blank project first-version commit (baseVersionId: null) and concurrent first-version conflict", async () => {
    const { repo, service } = setupService()
    const visitor = randomUUID()
    const blank = await service.createProject({
      visitorId: visitor,
      title: "First App",
    })
    assert.equal(blank.currentVersionId, null)

    const req1 = randomUUID()
    const req2 = randomUUID()
    for (const [reqId, candId] of [
      [req1, "cand-a"],
      [req2, "cand-b"],
    ]) {
      repo.seedMessage({
        projectId: blank.id,
        requestId: reqId,
        role: "assistant",
        status: "pending",
        versionId: null,
        parts: {
          publicParts: [{ type: "text", text: "Creating app" }],
          execution: {
            baseVersionId: null,
            inputHash: reqId,
            origin: "generate",
            targetKind: "app",
            attempt: 0,
            candidateId: candId,
            proposal: {
              kind: "app",
              files: {
                "App.jsx": SAMPLE_APP_JSX,
                "styles.css": SAMPLE_STYLES_CSS,
              },
              summary: `Initial ${candId}`,
            },
            toolNames: ["writeApp"],
          },
        },
      })
    }

    // Pending requestStatus exposes staged proposal while messages[] strips execution
    const pendingDetail = await service.getProjectDetail({
      visitorId: visitor,
      projectId: blank.id,
      requestId: req1,
    })
    assert.equal(pendingDetail.requestStatus?.status, "pending")
    assert.equal(pendingDetail.requestStatus?.proposal?.kind, "app")
    assert.equal("execution" in pendingDetail.messages[0], false)

    const [res1, res2] = await Promise.all([
      service.confirmCandidate({
        visitorId: visitor,
        projectId: blank.id,
        ref: {
          requestId: req1,
          baseVersionId: null,
          attempt: 0,
          candidateId: "cand-a",
        },
        outcome: "ready",
      }),
      service.confirmCandidate({
        visitorId: visitor,
        projectId: blank.id,
        ref: {
          requestId: req2,
          baseVersionId: null,
          attempt: 0,
          candidateId: "cand-b",
        },
        outcome: "ready",
      }),
    ])

    const statuses = [res1.status, res2.status].sort()
    assert.deepEqual(statuses, ["conflict", "saved"])
    const conflict = res1.status === "conflict" ? res1 : res2
    assert.equal(conflict.code, "VERSION_CONFLICT")
    assert.equal(repo._state.versions.size, 1)
  })

  it("handles confirmCandidate: happy commit, idempotent replay, concurrent replay, 409 conflict rollback, stale ref, failed outcome, cross-visitor 404", async () => {
    const { repo, service } = setupService()
    const visitorA = randomUUID()
    const visitorB = randomUUID()

    const project = await service.createProject({
      visitorId: visitorA,
      seedId: "board",
    })
    const v1 = project.currentVersionId
    assert.ok(v1)

    // Stage an element patch candidate on v1
    const req1 = randomUUID()
    const targetSnippet = `<button className="cta">Add Task</button>`
    const start = SAMPLE_APP_JSX.indexOf(targetSnippet)
    const end = start + targetSnippet.length
    const replacement = `<button className="cta">Create Task</button>`

    repo.seedMessage({
      projectId: project.id,
      requestId: req1,
      role: "assistant",
      status: "pending",
      versionId: null,
      parts: {
        publicParts: [{ type: "text", text: "Updating button label" }],
        execution: {
          baseVersionId: v1,
          inputHash: computeInputHash({ req: req1 }),
          origin: "generate",
          targetKind: "element",
          attempt: 0,
          candidateId: "cand-v2",
          proposal: {
            kind: "element",
            target: {
              baseVersionId: v1,
              start,
              end,
              originalSource: targetSnippet,
            },
            elementId: "btn-1",
            scope: "single",
            change: { type: "text", text: "Create Task" },
            replacementSource: replacement,
            summary: "Rename CTA button",
          },
          toolNames: ["editElement"],
        },
      },
    })

    // Cross-visitor confirm -> 404
    await assert.rejects(
      () =>
        service.confirmCandidate({
          visitorId: visitorB,
          projectId: project.id,
          ref: {
            requestId: req1,
            baseVersionId: v1,
            attempt: 0,
            candidateId: "cand-v2",
          },
          outcome: "ready",
        }),
      (err) => err instanceof VersionsServiceError && err.statusCode === 404
    )

    // Stale candidateId -> 409 conflict
    const stale = await service.confirmCandidate({
      visitorId: visitorA,
      projectId: project.id,
      ref: {
        requestId: req1,
        baseVersionId: v1,
        attempt: 0,
        candidateId: "wrong-candidate",
      },
      outcome: "ready",
    })
    assert.deepEqual(stale, {
      status: "conflict",
      code: "STALE_OR_MISMATCHED_CANDIDATE",
    })

    // Concurrent duplicate confirmCandidate calls: one commits, one replays idempotently
    const [rA, rB] = await Promise.all([
      service.confirmCandidate({
        visitorId: visitorA,
        projectId: project.id,
        ref: {
          requestId: req1,
          baseVersionId: v1,
          attempt: 0,
          candidateId: "cand-v2",
        },
        outcome: "ready",
      }),
      service.confirmCandidate({
        visitorId: visitorA,
        projectId: project.id,
        ref: {
          requestId: req1,
          baseVersionId: v1,
          attempt: 0,
          candidateId: "cand-v2",
        },
        outcome: "ready",
      }),
    ])

    assert.equal(rA.status, "saved")
    assert.equal(rB.status, "saved")
    assert.equal(rA.versionId, rB.versionId)
    assert.equal(rB.idempotent, true)
    assert.ok(rA.files["App.jsx"].includes(replacement))
    assert.equal(rA.files["styles.css"], SAMPLE_STYLES_CSS)

    // Execution temporary proposal must be pruned after save
    const savedMsg = await repo.findAssistantMessage(project.id, req1)
    assert.equal(savedMsg.status, "saved")
    assert.equal(savedMsg.versionId, rA.versionId)
    assert.equal("proposal" in savedMsg.parts.execution, false)

    // Explicit sequential idempotent replay still returns idempotent: true
    const replay = await service.confirmCandidate({
      visitorId: visitorA,
      projectId: project.id,
      ref: {
        requestId: req1,
        baseVersionId: v1,
        attempt: 0,
        candidateId: "cand-v2",
      },
      outcome: "ready",
    })
    assert.deepEqual(replay, {
      status: "saved",
      versionId: rA.versionId,
      idempotent: true,
    })

    // 409 VERSION_CONFLICT: stage a candidate referencing stale v1 while project is now at v2
    const reqStaleBase = randomUUID()
    repo.seedMessage({
      projectId: project.id,
      requestId: reqStaleBase,
      role: "assistant",
      status: "pending",
      versionId: null,
      parts: {
        publicParts: [],
        execution: {
          baseVersionId: v1,
          inputHash: "stale-base",
          origin: "generate",
          targetKind: "app",
          attempt: 0,
          candidateId: "cand-stale-base",
          proposal: {
            kind: "app",
            files: { "App.jsx": SAMPLE_APP_JSX, "styles.css": "" },
            summary: "Stale app overwrite",
          },
          toolNames: ["writeApp"],
        },
      },
    })

    const versionCountBefore = repo._state.versions.size
    const conflictRes = await service.confirmCandidate({
      visitorId: visitorA,
      projectId: project.id,
      ref: {
        requestId: reqStaleBase,
        baseVersionId: v1,
        attempt: 0,
        candidateId: "cand-stale-base",
      },
      outcome: "ready",
    })
    assert.deepEqual(conflictRes, {
      status: "conflict",
      code: "VERSION_CONFLICT",
    })
    // Transaction rolled back: no orphan version inserted, pointer remains at rA.versionId
    assert.equal(repo._state.versions.size, versionCountBefore)
    assert.equal(
      repo._state.projects.get(project.id).currentVersionId,
      rA.versionId
    )

    // outcome === "failed" marks message failed, prunes proposal, preserves currentVersionId
    const reqFail = randomUUID()
    repo.seedMessage({
      projectId: project.id,
      requestId: reqFail,
      role: "assistant",
      status: "pending",
      versionId: null,
      parts: {
        publicParts: [],
        execution: {
          baseVersionId: rA.versionId,
          inputHash: "fail-case",
          origin: "generate",
          targetKind: "app",
          attempt: 0,
          candidateId: "cand-fail",
          proposal: {
            kind: "app",
            files: { "App.jsx": SAMPLE_APP_JSX, "styles.css": "" },
            summary: "Will fail mount",
          },
          toolNames: ["writeApp"],
        },
      },
    })

    const failRes = await service.confirmCandidate({
      visitorId: visitorA,
      projectId: project.id,
      ref: {
        requestId: reqFail,
        baseVersionId: rA.versionId,
        attempt: 0,
        candidateId: "cand-fail",
      },
      outcome: "failed",
    })
    assert.deepEqual(failRes, { status: "failed" })
    assert.equal(
      repo._state.projects.get(project.id).currentVersionId,
      rA.versionId
    )
    const failedMsg = await repo.findAssistantMessage(project.id, reqFail)
    assert.equal(failedMsg.status, "failed")
    assert.equal("proposal" in failedMsg.parts.execution, false)
  })

  it("handles claimRepairSlot: atomic claim, double-claim rejection, stop reasons, and timeout recovery", async () => {
    let fakeNow = new Date("2026-01-02T00:00:00.000Z")
    const { repo, service } = setupService(() => fakeNow)
    const visitorA = randomUUID()
    const visitorB = randomUUID()

    const project = await service.createProject({
      visitorId: visitorA,
      seedId: "board",
    })
    const v1 = project.currentVersionId

    const reqId = randomUUID()
    const proposal = {
      kind: "app",
      files: { "App.jsx": SAMPLE_APP_JSX, "styles.css": SAMPLE_STYLES_CSS },
      summary: "Attempt 0 app",
    }
    repo.seedMessage({
      projectId: project.id,
      requestId: reqId,
      role: "assistant",
      status: "pending",
      versionId: null,
      parts: {
        publicParts: [{ type: "text", text: "Generated" }],
        execution: {
          baseVersionId: v1,
          inputHash: "h1",
          origin: "generate",
          targetKind: "app",
          attempt: 0,
          candidateId: "cand-0",
          proposal,
          toolNames: ["writeApp"],
        },
      },
    })

    const diagnostic = {
      phase: "mount",
      code: "RENDER_ERROR",
      file: "App.jsx",
      line: 12,
      column: 4,
      message: "ReferenceError: foo is not defined",
    }

    // Cross-visitor claim -> 404
    await assert.rejects(
      () =>
        service.claimRepairSlot({
          visitorId: visitorB,
          projectId: project.id,
          incoming: {
            requestId: reqId,
            baseVersionId: v1,
            attempt: 0,
            candidateId: "cand-0",
          },
          codeRelated: true,
          withinScope: true,
          diagnostic,
        }),
      (err) => err instanceof VersionsServiceError && err.statusCode === 404
    )

    // Concurrent double repair claim: exactly one wins "repair", second gets "ignore"
    const [claim1, claim2] = await Promise.all([
      service.claimRepairSlot({
        visitorId: visitorA,
        projectId: project.id,
        incoming: {
          requestId: reqId,
          baseVersionId: v1,
          attempt: 0,
          candidateId: "cand-0",
        },
        codeRelated: true,
        withinScope: true,
        diagnostic,
        ttlMs: 30_000,
      }),
      service.claimRepairSlot({
        visitorId: visitorA,
        projectId: project.id,
        incoming: {
          requestId: reqId,
          baseVersionId: v1,
          attempt: 0,
          candidateId: "cand-0",
        },
        codeRelated: true,
        withinScope: true,
        diagnostic,
        ttlMs: 30_000,
      }),
    ])

    const actions = [claim1.action, claim2.action].sort()
    assert.deepEqual(actions, ["ignore", "repair"])
    const winner = claim1.action === "repair" ? claim1 : claim2
    assert.equal(winner.attempt, 1)
    assert.deepEqual(winner.failedProposal, proposal)
    assert.equal(winner.diagnostic.message, diagnostic.message)

    // Stored message transitioned to repairing, attempt=1, candidateId=null, proposal=null
    const repairingMsg = await repo.findAssistantMessage(project.id, reqId)
    assert.equal(repairingMsg.status, "repairing")
    assert.equal(repairingMsg.parts.execution.attempt, 1)
    assert.equal(repairingMsg.parts.execution.candidateId, null)
    assert.equal(repairingMsg.parts.execution.proposal, null)
    assert.deepEqual(repairingMsg.parts.execution.failedProposal, proposal)

    // Advance clock past expiresAt -> getProjectDetail(?requestId=...) marks it failed with EXECUTION_TIMEOUT
    fakeNow = new Date("2026-01-02T00:01:00.000Z")
    const detail = await service.getProjectDetail({
      visitorId: visitorA,
      projectId: project.id,
      requestId: reqId,
    })
    assert.equal(detail.requestStatus?.status, "failed")
    assert.equal(detail.requestStatus?.stopReason, "EXECUTION_TIMEOUT")
    assert.equal(detail.requestStatus?.proposal, null)
    const timedOutMsg = await repo.findAssistantMessage(project.id, reqId)
    assert.equal(timedOutMsg.status, "failed")
    assert.equal("failedProposal" in timedOutMsg.parts.execution, false)
    assert.equal("diagnostic" in timedOutMsg.parts.execution, false)

    // Restore candidate triggers "stop" and marks message failed
    const restoreReqId = randomUUID()
    repo.seedMessage({
      projectId: project.id,
      requestId: restoreReqId,
      role: "assistant",
      status: "pending",
      versionId: null,
      parts: {
        publicParts: [],
        execution: {
          baseVersionId: v1,
          inputHash: "restore-h",
          origin: "restore",
          targetKind: "app",
          attempt: 0,
          candidateId: "cand-restore",
          proposal,
          toolNames: [],
        },
      },
    })
    const stopRes = await service.claimRepairSlot({
      visitorId: visitorA,
      projectId: project.id,
      incoming: {
        requestId: restoreReqId,
        baseVersionId: v1,
        attempt: 0,
        candidateId: "cand-restore",
      },
      codeRelated: true,
      withinScope: true,
      diagnostic,
    })
    assert.deepEqual(stopRes, {
      action: "stop",
      stopReason: "RESTORE_NOT_REPAIRABLE",
    })
    const stoppedMsg = await repo.findAssistantMessage(project.id, restoreReqId)
    assert.equal(stoppedMsg.status, "failed")
    assert.equal("proposal" in stoppedMsg.parts.execution, false)

    // Stale baseVersionId (project moved to a newer version) -> "ignore", DB untouched
    const staleReqId = randomUUID()
    repo.seedMessage({
      projectId: project.id,
      requestId: staleReqId,
      role: "assistant",
      status: "pending",
      versionId: null,
      parts: {
        publicParts: [],
        execution: {
          baseVersionId: v1,
          inputHash: "stale-repair",
          origin: "generate",
          targetKind: "app",
          attempt: 0,
          candidateId: "cand-stale",
          proposal,
          toolNames: ["writeApp"],
        },
      },
    })
    const newerVersion = repo.seedVersion({
      projectId: project.id,
      parentId: v1,
      files: { "App.jsx": SAMPLE_APP_JSX, "styles.css": SAMPLE_STYLES_CSS },
      summary: "Newer version",
    })
    repo.setProjectVersionDirect(project.id, newerVersion.id)

    const staleRepair = await service.claimRepairSlot({
      visitorId: visitorA,
      projectId: project.id,
      incoming: {
        requestId: staleReqId,
        baseVersionId: v1,
        attempt: 0,
        candidateId: "cand-stale",
      },
      codeRelated: true,
      withinScope: true,
      diagnostic,
    })
    assert.deepEqual(staleRepair, { action: "ignore" })
    const untouchedMsg = await repo.findAssistantMessage(project.id, staleReqId)
    assert.equal(untouchedMsg.status, "pending")
  })

  it("handles cancelRequest: cancels inflight/pending and never rolls back saved versions", async () => {
    const { repo, service } = setupService()
    const visitorA = randomUUID()
    const visitorB = randomUUID()

    const project = await service.createProject({
      visitorId: visitorA,
      seedId: "board",
    })
    const v1 = project.currentVersionId

    // Cancel pending -> transitions to cancelled and prunes proposal
    const pendingReq = randomUUID()
    repo.seedMessage({
      projectId: project.id,
      requestId: pendingReq,
      role: "assistant",
      status: "pending",
      versionId: null,
      parts: {
        publicParts: [],
        execution: {
          baseVersionId: v1,
          inputHash: "cancel-p",
          origin: "generate",
          targetKind: "app",
          attempt: 0,
          candidateId: "cand-c",
          proposal: {
            kind: "app",
            files: { "App.jsx": SAMPLE_APP_JSX, "styles.css": "" },
            summary: "Pending",
          },
          toolNames: ["writeApp"],
        },
      },
    })

    const cancelPending = await service.cancelRequest({
      visitorId: visitorA,
      projectId: project.id,
      requestId: pendingReq,
    })
    assert.deepEqual(cancelPending, { status: "cancelled", versionId: null })
    const cancelledMsg = await repo.findAssistantMessage(project.id, pendingReq)
    assert.equal(cancelledMsg.status, "cancelled")
    assert.equal("proposal" in cancelledMsg.parts.execution, false)

    // Cancel already-saved request -> keeps saved status and versionId untouched!
    const detail = await service.getProjectDetail({
      visitorId: visitorA,
      projectId: project.id,
    })
    const savedAssistantMsg = detail.messages.find(
      (m) => m.role === "assistant" && m.status === "saved"
    )
    assert.ok(savedAssistantMsg)

    const cancelSaved = await service.cancelRequest({
      visitorId: visitorA,
      projectId: project.id,
      requestId: savedAssistantMsg.requestId,
    })
    assert.deepEqual(cancelSaved, { status: "saved", versionId: v1 })
    assert.equal(repo._state.projects.get(project.id).currentVersionId, v1)

    // Cross-visitor cancel -> 404
    await assert.rejects(
      () =>
        service.cancelRequest({
          visitorId: visitorB,
          projectId: project.id,
          requestId: savedAssistantMsg.requestId,
        }),
      (err) => err instanceof VersionsServiceError && err.statusCode === 404
    )
  })
})

describe("drizzle migration SQL verification", () => {
  it("contains all required tables, foreign keys, unique indexes, and partial unique index", () => {
    const drizzleDir = resolve(process.cwd(), "drizzle")
    const entries = readdirSync(drizzleDir)
    const migrationFile = entries.find(
      (name) => name.startsWith("0000_") && name.endsWith(".sql")
    )
    assert.ok(migrationFile, "Expected drizzle/0000_*.sql migration file")

    const sql = readFileSync(resolve(drizzleDir, migrationFile), "utf8")
    const journal = JSON.parse(
      readFileSync(resolve(drizzleDir, "meta", "_journal.json"), "utf8")
    )
    assert.equal(journal.entries.length, 1)

    assert.match(sql, /CREATE TABLE "projects"/)
    assert.match(sql, /CREATE TABLE "versions"/)
    assert.match(sql, /CREATE TABLE "messages"/)

    assert.match(sql, /"projects_visitor_updated_idx"/)
    assert.match(sql, /"versions_project_request_uidx"/)
    assert.match(sql, /"versions_project_created_idx"/)
    assert.match(sql, /"messages_project_request_role_uidx"/)
    assert.match(
      sql,
      /CREATE UNIQUE INDEX "messages_one_inflight_per_project_uidx" ON "messages" USING btree \("project_id"\) WHERE role = 'assistant' AND status IN \('generating', 'repairing'\)/
    )

    assert.match(sql, /ON DELETE cascade/)
    assert.match(sql, /ON DELETE set null/)
  })

  it("mapErrorToResponse maps domain and DB connectivity errors without leaking secrets", async () => {
    const r404 = mapErrorToResponse(
      new VersionsServiceError(404, "PROJECT_NOT_FOUND", "Project not found")
    )
    assert.equal(r404.status, 404)

    const r422 = mapErrorToResponse(
      new ProposalValidationError("JSX_PARSE_ERROR", "Syntax error")
    )
    assert.equal(r422.status, 422)

    const r503a = mapErrorToResponse(new DatabaseNotConfiguredError())
    assert.equal(r503a.status, 503)
    const body503a = await r503a.text()
    assert.ok(!body503a.includes("postgres://"))

    const dbErr = Object.assign(
      new Error("connect ECONNREFUSED postgres://secret:pass@db.internal:5432"),
      { code: "ECONNREFUSED" }
    )
    const r503b = mapErrorToResponse(dbErr)
    assert.equal(r503b.status, 503)
    const body503b = await r503b.text()
    assert.ok(!body503b.includes("secret:pass"))
  })

  it("normalizeDatabaseUrl promotes deprecated pg sslmode aliases to verify-full", () => {
    assert.equal(
      normalizeDatabaseUrl(
        "postgresql://user:pass@ep-demo.aws.neon.tech/neondb?channel_binding=require&sslmode=require"
      ),
      "postgresql://user:pass@ep-demo.aws.neon.tech/neondb?channel_binding=require&sslmode=verify-full"
    )
    assert.equal(
      normalizeDatabaseUrl(
        "postgresql://user:pass@ep-demo.aws.neon.tech/neondb?uselibpqcompat=true&sslmode=require"
      ),
      "postgresql://user:pass@ep-demo.aws.neon.tech/neondb?uselibpqcompat=true&sslmode=require"
    )
    assert.equal(
      normalizeDatabaseUrl(
        "postgresql://user:pass@localhost:5432/neondb?sslmode=disable"
      ),
      "postgresql://user:pass@localhost:5432/neondb?sslmode=disable"
    )
    assert.equal(
      normalizeDatabaseUrl("/var/run/postgresql neondb"),
      "/var/run/postgresql neondb"
    )
  })
})
