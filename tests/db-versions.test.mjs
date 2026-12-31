import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { readdirSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, it } from "node:test"
import {
  AuthNotConfiguredError,
  assertSameOrigin,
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
import { authErrorMessage } from "../src/lib/auth-client.ts"
import { isValidUuid, sanitizeRedirectPath } from "../src/lib/utils.ts"
import { GENERATED_BOARD } from "./fixtures/generated-board.ts"

const USER_A = "user-a"
const USER_B = "user-b"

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
      async softDeleteProject(projectId, userId) {
        const row = draft.projects.get(projectId)
        if (!row || row.userId !== userId || row.deletedAt) return false
        row.deletedAt = nextDate()
        return true
      },

      async insertProject(input) {
        const now = nextDate()
        const row = {
          id: randomUUID(),
          userId: input.userId,
          title: input.title,
          currentVersionId: input.currentVersionId,
          createdAt: now,
          updatedAt: now,
        }
        draft.projects.set(row.id, row)
        return structuredClone(row)
      },

      async findProject(projectId, userId) {
        const row = draft.projects.get(projectId)
        return row && row.userId === userId && !row.deletedAt
          ? structuredClone(row)
          : null
      },

      async conditionalUpdateCurrentVersion(input) {
        const row = draft.projects.get(input.projectId)
        if (
          !row ||
          row.userId !== input.userId ||
          row.deletedAt ||
          row.currentVersionId !== input.expectedCurrentVersionId
        ) {
          return false
        }
        row.currentVersionId = input.nextVersionId
        if (input.nextTitle !== undefined) {
          row.title = input.nextTitle
        }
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
        (row) => row.userId === input.userId && !row.deletedAt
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

    async findProject(projectId, userId) {
      const row = state.projects.get(projectId)
      return row && row.userId === userId && !row.deletedAt
        ? structuredClone(row)
        : null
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

describe("route parameters", () => {
  it("accepts UUIDs and rejects malformed project IDs", () => {
    assert.equal(isValidUuid(randomUUID()), true)
    assert.equal(isValidUuid("abc"), false)
  })

  it("preserves local paths and falls back to home for external or login redirects", () => {
    assert.equal(sanitizeRedirectPath("/project/abc?x=1"), "/project/abc?x=1")
    for (const value of [
      "//evil.com",
      "https://evil.com",
      "/\\evil.com",
      "/login",
      "/login?redirect=/",
      null,
      42,
      ["/project/abc"],
    ]) {
      assert.equal(sanitizeRedirectPath(value), "/")
    }
  })
})

describe("authErrorMessage", () => {
  it("recognizes an unavailable service by code or HTTP status alone", () => {
    const unavailable = "登录服务暂时不可用，请检查数据库与认证配置后刷新页面。"
    assert.equal(
      authErrorMessage({ status: 400, code: "SERVICE_UNAVAILABLE" }),
      unavailable
    )
    assert.equal(authErrorMessage({ status: 503 }), unavailable)
  })

  it("distinguishes invalid credentials, duplicate accounts and unknown errors", () => {
    assert.equal(
      authErrorMessage({ status: 401, code: "INVALID_EMAIL_OR_PASSWORD" }),
      "邮箱或密码不正确。"
    )
    for (const code of [
      "USER_ALREADY_EXISTS",
      "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL",
    ]) {
      assert.equal(
        authErrorMessage({ status: 422, code }),
        "该邮箱已注册，请直接登录或使用其他邮箱。"
      )
    }
    assert.equal(authErrorMessage({ status: 400 }), "操作失败，请稍后重试。")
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
    const service = createVersionsService({ repo, now: nowFn })
    async function createSavedProject(files = GENERATED_BOARD.files) {
      const { id: projectId } = await service.createProject({
        userId: USER_A,
        title: GENERATED_BOARD.title,
      })
      const requestId = randomUUID()
      const { id: versionId } = repo.seedVersion({
        projectId,
        requestId,
        files,
        summary: GENERATED_BOARD.summary,
      })
      repo.setProjectVersionDirect(projectId, versionId)
      const saved = { projectId, requestId, versionId, status: "saved" }
      repo.seedMessage({
        ...saved,
        role: "user",
        parts: {
          publicParts: [{ type: "text", text: GENERATED_BOARD.prompt }],
        },
      })
      repo.seedMessage({
        ...saved,
        role: "assistant",
        parts: {
          publicParts: GENERATED_BOARD.assistantParts,
          execution: {
            baseVersionId: null,
            origin: "generate",
            attempt: 0,
            toolNames: ["writeApp"],
          },
        },
      })
      return (await service.getProjectDetail({ userId: USER_A, projectId }))
        .project
    }
    return { repo, service, createSavedProject }
  }

  it("hides another user's project even with valid version and candidate references", async () => {
    const { service, createSavedProject } = setupService()
    const { id: projectId, currentVersionId: baseVersionId } =
      await createSavedProject()
    const other = { userId: USER_B, projectId }
    const restore = {
      projectId,
      baseVersionId,
      sourceVersionId: baseVersionId,
      requestId: randomUUID(),
    }
    const { ref } = await service.createRestoreProposal({
      userId: USER_A,
      ...restore,
    })
    const missing = { statusCode: 404, code: "PROJECT_NOT_FOUND" }

    assert.deepEqual(await service.listProjects({ userId: USER_B }), {
      projects: [],
      nextCursor: null,
    })
    assert.equal(await service.getProjectDetail(other), null)
    assert.equal(await service.deleteProject(other), false)
    await assert.rejects(
      service.beginChatTurn({
        ...other,
        requestId: randomUUID(),
        baseVersionId,
        message: "修改看板",
      }),
      missing
    )
    await assert.rejects(
      service.createRestoreProposal({ userId: USER_B, ...restore }),
      missing
    )
    await assert.rejects(
      service.confirmCandidate({ ...other, ref, outcome: "ready" }),
      missing
    )
    const detail = await service.getProjectDetail({
      userId: USER_A,
      projectId,
      requestId: ref.requestId,
    })
    assert.equal(detail.requestStatus.status, "pending")
    assert.equal(detail.project.currentVersionId, baseVersionId)
  })

  it("lists only created projects, paginates, and leaves the list empty after deletion", async () => {
    const { service, createSavedProject } = setupService()
    const empty = { projects: [], nextCursor: null }
    assert.deepEqual(await service.listProjects({ userId: USER_A }), empty)
    const saved = await createSavedProject()
    assert.equal(saved.title, GENERATED_BOARD.title)
    assert.ok(saved.currentVersionId)

    const blank = await service.createProject({
      userId: USER_A,
      title: "  Blank Workspace  ",
    })
    assert.equal(blank.title, "Blank Workspace")
    assert.equal(blank.currentVersionId, null)

    // Lists all 2 projects newest first with cursor pagination
    const page1 = await service.listProjects({ userId: USER_A, limit: 1 })
    assert.equal(page1.projects.length, 1)
    assert.equal(page1.projects[0].id, blank.id)
    assert.ok(page1.nextCursor)

    const page2 = await service.listProjects({
      userId: USER_A,
      limit: 1,
      cursor: page1.nextCursor,
    })
    assert.equal(page2.projects.length, 1)
    assert.equal(page2.projects[0].id, saved.id)
    assert.equal(page2.nextCursor, null)

    // Unknown project returns null
    assert.equal(
      await service.getProjectDetail({
        userId: USER_A,
        projectId: randomUUID(),
      }),
      null
    )

    // Detail returns clean version files, strips files from version summaries, strips execution from messages
    const savedProject = { userId: USER_A, projectId: saved.id }
    const detail = await service.getProjectDetail(savedProject)
    assert.ok(detail)
    assert.deepEqual(detail.version?.files, GENERATED_BOARD.files)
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
          userId: USER_A,
          projectId: blank.id,
          versionId: saved.currentVersionId,
        }),
      (err) =>
        err instanceof VersionsServiceError &&
        err.statusCode === 404 &&
        err.code === "VERSION_NOT_FOUND"
    )

    assert.equal(await service.deleteProject(savedProject), true)
    assert.equal(await service.getProjectDetail(savedProject), null)
    assert.equal(await service.deleteProject(savedProject), false)
    assert.deepEqual(
      (await service.listProjects({ userId: USER_A })).projects,
      [blank]
    )
    assert.equal(
      await service.deleteProject({ userId: USER_A, projectId: blank.id }),
      true
    )
    assert.deepEqual(await service.listProjects({ userId: USER_A }), empty)
  })

  it("handles blank project first-version commit (baseVersionId: null) and concurrent first-version conflict", async () => {
    const { repo, service } = setupService()
    const blank = await service.createProject({
      userId: USER_A,
    })
    assert.equal(blank.title, "未命名项目")
    assert.equal(blank.currentVersionId, null)

    const req1 = randomUUID()
    const req2 = randomUUID()
    for (const [reqId, candId, title] of [
      [req1, "cand-a", "番茄钟"],
      [req2, "cand-b", "专注清单"],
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
              title,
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
      userId: USER_A,
      projectId: blank.id,
      requestId: req1,
    })
    assert.equal(pendingDetail.requestStatus?.status, "pending")
    assert.equal(pendingDetail.requestStatus?.proposal?.kind, "app")
    assert.equal("execution" in pendingDetail.messages[0], false)

    const [res1, res2] = await Promise.all([
      service.confirmCandidate({
        userId: USER_A,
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
        userId: USER_A,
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
    const saved = res1.status === "saved" ? res1 : res2
    const expectedTitle = res1.status === "saved" ? "番茄钟" : "专注清单"
    assert.equal(saved.title, expectedTitle)
    assert.equal(repo._state.projects.get(blank.id).title, expectedTitle)
    const conflict = res1.status === "conflict" ? res1 : res2
    assert.equal(conflict.code, "VERSION_CONFLICT")
    assert.equal(repo._state.versions.size, 1)

    // Subsequent app updates (baseVersionId !== null) keep the initial project title
    const req3 = randomUUID()
    repo.seedMessage({
      projectId: blank.id,
      requestId: req3,
      role: "assistant",
      status: "pending",
      versionId: null,
      parts: {
        publicParts: [{ type: "text", text: "Updating app" }],
        execution: {
          baseVersionId: saved.versionId,
          inputHash: req3,
          origin: "generate",
          targetKind: "app",
          attempt: 0,
          candidateId: "cand-c",
          proposal: {
            kind: "app",
            title: "不应覆盖的标题",
            files: {
              "App.jsx": SAMPLE_APP_JSX,
              "styles.css": SAMPLE_STYLES_CSS,
            },
            summary: "Follow-up update",
          },
          toolNames: ["writeApp"],
        },
      },
    })
    const res3 = await service.confirmCandidate({
      userId: USER_A,
      projectId: blank.id,
      ref: {
        requestId: req3,
        baseVersionId: saved.versionId,
        attempt: 0,
        candidateId: "cand-c",
      },
      outcome: "ready",
    })
    assert.equal(res3.status, "saved")
    assert.equal(res3.title, expectedTitle)
    assert.equal(repo._state.projects.get(blank.id).title, expectedTitle)
  })

  it("handles confirmCandidate: happy commit, idempotent replay, concurrent replay, 409 conflict rollback, stale ref, failed outcome, missing project 404", async () => {
    const { repo, service, createSavedProject } = setupService()
    const project = await createSavedProject({
      "App.jsx": SAMPLE_APP_JSX,
      "styles.css": SAMPLE_STYLES_CSS,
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

    // Missing project confirm -> 404
    await assert.rejects(
      () =>
        service.confirmCandidate({
          userId: USER_A,
          projectId: randomUUID(),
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
      userId: USER_A,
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
    const confirm = () =>
      service.confirmCandidate({
        userId: USER_A,
        projectId: project.id,
        ref: {
          requestId: req1,
          baseVersionId: v1,
          attempt: 0,
          candidateId: "cand-v2",
        },
        outcome: "ready",
      })
    const [rA, rB] = await Promise.all([confirm(), confirm()])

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
    const replay = await confirm()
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
      userId: USER_A,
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
      userId: USER_A,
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
    const { repo, service, createSavedProject } = setupService(() => fakeNow)
    const project = await createSavedProject()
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

    // Missing project claim -> 404
    await assert.rejects(
      () =>
        service.claimRepairSlot({
          userId: USER_A,
          projectId: randomUUID(),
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
    const claim = () =>
      service.claimRepairSlot({
        userId: USER_A,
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
      })
    const [claim1, claim2] = await Promise.all([claim(), claim()])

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
      userId: USER_A,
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
      userId: USER_A,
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
      userId: USER_A,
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
    const { repo, service, createSavedProject } = setupService()
    const project = await createSavedProject()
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
      userId: USER_A,
      projectId: project.id,
      requestId: pendingReq,
    })
    assert.deepEqual(cancelPending, { status: "cancelled", versionId: null })
    const cancelledMsg = await repo.findAssistantMessage(project.id, pendingReq)
    assert.equal(cancelledMsg.status, "cancelled")
    assert.equal("proposal" in cancelledMsg.parts.execution, false)

    // Cancel already-saved request -> keeps saved status and versionId untouched!
    const detail = await service.getProjectDetail({
      userId: USER_A,
      projectId: project.id,
    })
    const savedAssistantMsg = detail.messages.find(
      (m) => m.role === "assistant" && m.status === "saved"
    )
    assert.ok(savedAssistantMsg)

    const cancelSaved = await service.cancelRequest({
      userId: USER_A,
      projectId: project.id,
      requestId: savedAssistantMsg.requestId,
    })
    assert.deepEqual(cancelSaved, { status: "saved", versionId: v1 })
    assert.equal(repo._state.projects.get(project.id).currentVersionId, v1)

    // Missing project cancel -> 404
    await assert.rejects(
      () =>
        service.cancelRequest({
          userId: USER_A,
          projectId: randomUUID(),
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
    const initialMigration = entries.find(
      (name) => name.startsWith("0000_") && name.endsWith(".sql")
    )
    const dropVisitorMigration = entries.find(
      (name) => name.startsWith("0001_") && name.endsWith(".sql")
    )
    assert.ok(initialMigration, "Expected drizzle/0000_*.sql migration file")
    assert.ok(
      dropVisitorMigration,
      "Expected drizzle/0001_*.sql migration file"
    )

    const sql0 = readFileSync(resolve(drizzleDir, initialMigration), "utf8")
    const sql1 = readFileSync(resolve(drizzleDir, dropVisitorMigration), "utf8")
    const journal = JSON.parse(
      readFileSync(resolve(drizzleDir, "meta", "_journal.json"), "utf8")
    )
    const softDelete = journal.entries.find(({ idx }) => idx === 2)
    assert.ok(softDelete)
    const sql2 = readFileSync(
      resolve(drizzleDir, `${softDelete.tag}.sql`),
      "utf8"
    )
    assert.match(
      sql2,
      /ALTER TABLE "projects" ADD COLUMN "deleted_at" timestamp with time zone/
    )

    const auth = journal.entries.find(({ idx }) => idx === 3)
    assert.ok(auth)
    assert.match(auth.tag, /^0003_/)
    const sql3 = readFileSync(resolve(drizzleDir, `${auth.tag}.sql`), "utf8")
    assert.match(sql3, /TRUNCATE TABLE "projects" CASCADE/)
    assert.match(sql3, /CREATE TABLE "user"/)
    assert.match(sql3, /CREATE TABLE "session"/)
    assert.match(sql3, /CREATE TABLE "account"/)
    assert.match(sql3, /CREATE TABLE "verification"/)
    assert.match(
      sql3,
      /ALTER TABLE "projects" ADD COLUMN "user_id" text NOT NULL/
    )
    assert.match(sql3, /"projects_user_updated_idx"/)

    assert.match(sql0, /CREATE TABLE "projects"/)
    assert.match(sql0, /CREATE TABLE "versions"/)
    assert.match(sql0, /CREATE TABLE "messages"/)

    assert.match(sql0, /"versions_project_request_uidx"/)
    assert.match(sql0, /"versions_project_created_idx"/)
    assert.match(sql0, /"messages_project_request_role_uidx"/)
    assert.match(
      sql0,
      /CREATE UNIQUE INDEX "messages_one_inflight_per_project_uidx" ON "messages" USING btree \("project_id"\) WHERE role = 'assistant' AND status IN \('generating', 'repairing'\)/
    )

    assert.match(sql0, /ON DELETE cascade/)
    assert.match(sql0, /ON DELETE set null/)

    assert.match(sql1, /DROP COLUMN "visitor_id"/)
    assert.match(sql1, /"projects_updated_idx"/)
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

    const authError = mapErrorToResponse(
      new AuthNotConfiguredError("BETTER_AUTH_SECRET=sensitive-value")
    )
    assert.equal(authError.status, 503)
    assert.doesNotMatch(await authError.text(), /sensitive-value/)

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
