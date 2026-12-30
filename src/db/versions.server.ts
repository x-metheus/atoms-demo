import { Buffer } from "node:buffer"
import { createHash, randomUUID } from "node:crypto"
import { and, asc, desc, eq, inArray, lt, or, sql } from "drizzle-orm"
import { parseSync } from "oxc-parser"
import { z } from "zod"
import type {
  AppFiles,
  CandidateRef,
  ChatRequest,
  ConfirmVersionResponse,
  Diagnostic,
  MessageStatus,
  ProjectSummary,
  PublicMessage,
  PublicMessagePart,
  RequestExecutionStatus,
  RestoreProposalResponse,
  RestoreRequest,
  RunState,
  SeedDefinition,
  ServerExecutionRecord,
  StagedProposal,
  StoredMessageParts,
  VersionDiffSummary,
  VersionSnapshot,
  VersionSummary,
} from "@/types"
import {
  evaluateRepairEligibility,
  sanitizeDiagnostic,
} from "../agent/diagnostics.ts"
import { PatchError } from "../editor/patch.ts"
import {
  validateAppFileSizes,
  validateFullAppFiles,
  verifyAndApplyComponentPatch,
  verifyAndApplyElementPatch,
  verifySelectionOnServer,
} from "../editor/validation.ts"
import type { getSeed } from "../fixtures/board/index.ts"
import {
  isComponentsFeatureEnabled,
  ModelUnavailableError,
} from "../lib/env.server.ts"
import { parseAndInstrument } from "../preview/instrument.ts"
import { isValidUuid } from "./auth.server.ts"
import type { Database } from "./client.server.ts"
import { DatabaseNotConfiguredError, getDb } from "./client.server.ts"
import { messages, projects, versions } from "./schema.ts"

// Only the Vite server build can import the fixture's ?raw assets. Standalone
// Node consumers supply getSeed when they need to create a seeded project.
const loadDefaultSeed = import.meta.env?.SSR
  ? import.meta.glob<typeof getSeed>("../fixtures/board/index.ts", {
      eager: true,
      import: "getSeed",
    })["../fixtures/board/index.ts"]
  : undefined

const DEFAULT_UNTITLED_PROJECT_TITLE = "未命名项目"
const MAX_TITLE_LENGTH = 120
const DEFAULT_LIST_LIMIT = 20
const MAX_LIST_LIMIT = 50
const ATTEMPT_TTL_MS = 120_000
const REQUEST_TTL_MS = 180_000
const MAX_MODEL_CALLS = 4
export const REPAIR_STARTED = "首次检查失败，正在修复 1/1"
export { sanitizeDiagnostic }

export const createProjectBodySchema = z
  .object({
    title: z.string().trim().min(1).max(MAX_TITLE_LENGTH).optional(),
    seedId: z.literal("board").optional(),
  })
  .strict()

export const restoreBodySchema = z.strictObject({
  requestId: z.uuid(),
  baseVersionId: z.uuid().nullable(),
  sourceVersionId: z.uuid(),
})

export const confirmVersionBodySchema = z
  .object({
    requestId: z.uuid(),
    baseVersionId: z.uuid().nullable(),
    attempt: z.union([z.literal(0), z.literal(1)]),
    candidateId: z.string().min(1).max(128),
    outcome: z.enum(["ready", "failed"]),
  })
  .strict()

export class ProposalValidationError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = "ProposalValidationError"
    this.code = code
  }
}

export class VersionsServiceError extends Error {
  readonly statusCode: 400 | 404 | 409 | 422 | 429 | 503
  readonly code: string

  constructor(
    statusCode: VersionsServiceError["statusCode"],
    code: string,
    message: string
  ) {
    super(message)
    this.name = "VersionsServiceError"
    this.statusCode = statusCode
    this.code = code
  }
}

class VersionConflictRollbackError extends Error {
  constructor() {
    super("VERSION_CONFLICT")
    this.name = "VersionConflictRollbackError"
  }
}

function canonicalizeValue(value: unknown): string {
  if (value === null || value === undefined) {
    return "null"
  }
  if (typeof value === "boolean" || typeof value === "number") {
    return JSON.stringify(value)
  }
  if (typeof value === "string") {
    return JSON.stringify(value)
  }
  if (value instanceof Date) {
    return JSON.stringify(value.toISOString())
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeValue(item)).join(",")}]`
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
    const entries = keys.map(
      (key) => `${JSON.stringify(key)}:${canonicalizeValue(record[key])}`
    )
    return `{${entries.join(",")}}`
  }
  return JSON.stringify(String(value))
}

export function computeInputHash(payload: unknown): string {
  const canonical = canonicalizeValue(payload)
  return createHash("sha256").update(canonical, "utf8").digest("hex")
}

export function repairDecision(
  run: RunState,
  incoming: CandidateRef,
  codeRelated: boolean,
  withinScope: boolean
): "ignore" | "stop" | "repair" {
  const sameRef =
    run.requestId === incoming.requestId &&
    run.baseVersionId === incoming.baseVersionId &&
    run.attempt === incoming.attempt &&
    run.candidateId === incoming.candidateId

  if (run.status !== "pending" || !sameRef) {
    return "ignore"
  }
  if (run.origin !== "generate") {
    return "stop"
  }
  if (run.attempt >= 1 || !run.budgetAvailable) {
    return "stop"
  }
  if (!codeRelated || !withinScope) {
    return "stop"
  }
  return "repair"
}

export type MessageRecord = {
  id: string
  projectId: string
  requestId: string
  role: "user" | "assistant"
  parts: StoredMessageParts
  status: MessageStatus
  versionId: string | null
  createdAt: Date | string
}

export type ProjectRecord = {
  id: string
  visitorId: string
  title: string
  currentVersionId: string | null
  createdAt: Date | string
  updatedAt: Date | string
}

export type VersionSummaryRecord = {
  id: string
  projectId: string
  parentId: string | null
  requestId: string
  summary: string
  createdAt: Date | string
}

export type VersionRecord = VersionSummaryRecord & {
  files: AppFiles
}

function toIsoString(value: Date | string): string {
  return value instanceof Date
    ? value.toISOString()
    : new Date(value).toISOString()
}

function toProjectSummary(row: ProjectRecord): ProjectSummary {
  return {
    id: row.id,
    title: row.title,
    currentVersionId: row.currentVersionId,
    createdAt: toIsoString(row.createdAt),
    updatedAt: toIsoString(row.updatedAt),
  }
}

function toVersionSummary(row: VersionSummaryRecord): VersionSummary {
  return {
    id: row.id,
    projectId: row.projectId,
    parentId: row.parentId,
    requestId: row.requestId,
    summary: row.summary,
    createdAt: toIsoString(row.createdAt),
  }
}

function toVersionSnapshot(row: VersionRecord): VersionSnapshot {
  return {
    ...toVersionSummary(row),
    files: {
      "App.jsx": row.files["App.jsx"],
      "styles.css": row.files["styles.css"],
    },
  }
}

function componentSources(version: VersionSnapshot) {
  const jsx = version.files["App.jsx"]
  const parsed = parseAndInstrument(jsx, version.id, {
    includeComponents: true,
  })
  if (!parsed.ok) return null
  const sources = new Map<string, string>()
  for (const { name, start, end } of parsed.componentIndex) {
    // Multiple declarations with one name cannot be matched reliably.
    if (sources.has(name)) return null
    sources.set(name, jsx.slice(start, end))
  }
  return sources
}

export function computeVersionDiffSummary(
  current: VersionSnapshot,
  parent: VersionSnapshot | null
): VersionDiffSummary {
  const result: VersionDiffSummary = {
    currentVersionId: current.id,
    parentVersionId: parent?.id ?? null,
    hasParent: parent !== null,
    jsxChanged: false,
    cssChanged: false,
    addedComponents: [],
    removedComponents: [],
    modifiedComponents: [],
    summaryText: "当前版本是首个版本，没有可比较的上一个父版本。",
  }
  if (!parent) return result

  result.jsxChanged = current.files["App.jsx"] !== parent.files["App.jsx"]
  result.cssChanged = current.files["styles.css"] !== parent.files["styles.css"]
  const details = [result.jsxChanged ? "App.jsx 已修改" : "App.jsx 未变化"]
  if (result.jsxChanged) {
    const before = componentSources(parent)
    const after = componentSources(current)
    if (before && after) {
      for (const [name, source] of after) {
        if (!before.has(name)) result.addedComponents.push(name)
        else if (before.get(name) !== source)
          result.modifiedComponents.push(name)
      }
      for (const name of before.keys()) {
        if (!after.has(name)) result.removedComponents.push(name)
      }
      if (result.addedComponents.length)
        details.push(`新增组件 ${result.addedComponents.join("、")}`)
      if (result.removedComponents.length)
        details.push(`移除组件 ${result.removedComponents.join("、")}`)
      if (result.modifiedComponents.length)
        details.push(`修改组件 ${result.modifiedComponents.join("、")}`)
    }
  }
  details.push(result.cssChanged ? "styles.css 已修改" : "styles.css 未变化")
  result.summaryText = `${details.join("，")}。`
  return result
}

export function toPublicMessage(row: MessageRecord): PublicMessage {
  const publicParts = Array.isArray(row.parts.publicParts)
    ? [...row.parts.publicParts]
    : []

  return {
    id: row.id,
    projectId: row.projectId,
    requestId: row.requestId,
    role: row.role,
    parts: publicParts,
    status: row.status,
    versionId: row.versionId,
    createdAt: toIsoString(row.createdAt),
  }
}

export function pruneExecutionOnTerminal(
  exec: ServerExecutionRecord
): ServerExecutionRecord {
  const {
    proposal: _proposal,
    failedProposal: _failedProposal,
    diagnostic: _diagnostic,
    boundSelection: _boundSelection,
    originalPrompt: _originalPrompt,
    ...kept
  } = exec

  return {
    ...kept,
    toolNames: [...exec.toolNames],
  }
}

export function patchRange(
  source: string,
  start: number,
  end: number,
  expectedOriginal: string,
  replacement: string
): string {
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    end <= start ||
    end > source.length
  ) {
    throw new ProposalValidationError(
      "INVALID_PATCH_BOUNDS",
      `Patch range [${start}, ${end}] is out of bounds for source length ${source.length}`
    )
  }

  const actualOriginal = source.slice(start, end)
  if (actualOriginal !== expectedOriginal) {
    throw new ProposalValidationError(
      "TARGET_SOURCE_MISMATCH",
      "Staged target slice does not match the base App.jsx source"
    )
  }

  if (typeof replacement !== "string" || replacement.trim().length === 0) {
    throw new ProposalValidationError(
      "EMPTY_REPLACEMENT",
      "Replacement source must be a non-empty string"
    )
  }

  return `${source.slice(0, start)}${replacement}${source.slice(end)}`
}

export function assertValidAppJsx(source: string): void {
  if (typeof source !== "string" || source.trim().length === 0) {
    throw new ProposalValidationError(
      "EMPTY_APP_JSX",
      "App.jsx must be a non-empty string"
    )
  }

  const parsed = parseSync("App.jsx", source, {
    lang: "jsx",
    sourceType: "module",
  })

  if (parsed.errors.length > 0) {
    const firstError = parsed.errors.at(0)
    throw new ProposalValidationError(
      "JSX_PARSE_ERROR",
      firstError?.message ?? "Failed to parse App.jsx as valid JSX"
    )
  }
}

export function materializeProposalFiles(
  baseFiles: AppFiles | null,
  proposal: StagedProposal,
  baseVersionId: string | null
): AppFiles {
  if (proposal.kind === "app") {
    const filesObj = proposal.files as Partial<AppFiles> | undefined
    const appJsx = filesObj?.["App.jsx"]
    const stylesCss = filesObj?.["styles.css"]
    if (typeof appJsx !== "string" || typeof stylesCss !== "string") {
      throw new ProposalValidationError(
        "INVALID_APP_FILES",
        "App proposal must provide both App.jsx and styles.css strings"
      )
    }
    const validation = validateFullAppFiles({
      "App.jsx": appJsx,
      "styles.css": stylesCss,
    })
    if (!validation.ok) {
      throw new ProposalValidationError(
        validation.diagnostic.code === "JSX_PARSE"
          ? "JSX_PARSE_ERROR"
          : "AST_VALIDATION_ERROR",
        validation.diagnostic.message
      )
    }
    return {
      "App.jsx": appJsx,
      "styles.css": stylesCss,
    }
  }

  if (
    !baseFiles ||
    typeof baseFiles["App.jsx"] !== "string" ||
    typeof baseFiles["styles.css"] !== "string"
  ) {
    throw new ProposalValidationError(
      "MISSING_BASE_FILES",
      "Targeted element/component proposals require existing base version files"
    )
  }

  if (
    baseVersionId === null ||
    proposal.target.baseVersionId !== baseVersionId
  ) {
    throw new ProposalValidationError(
      "TARGET_VERSION_MISMATCH",
      "Staged target baseVersionId does not match the candidate baseVersionId"
    )
  }

  function localFiles(jsx: string, css: string): AppFiles {
    const files = { "App.jsx": jsx, "styles.css": css }
    const validation = validateAppFileSizes(files)
    if (!validation.ok)
      throw new ProposalValidationError(
        "INVALID_APP_FILES",
        validation.diagnostic.message
      )
    return files
  }
  try {
    if (proposal.kind === "element") {
      const { replacementJsx, patchedJsx } = verifyAndApplyElementPatch(
        baseFiles["App.jsx"],
        baseVersionId,
        proposal.target,
        proposal.change
      )
      if (
        proposal.replacementSource &&
        proposal.replacementSource !== replacementJsx
      ) {
        throw new ProposalValidationError(
          "REPLACEMENT_MISMATCH",
          "Staged element replacement does not match deterministic patch output"
        )
      }
      return localFiles(patchedJsx, baseFiles["styles.css"])
    }

    const { patchedJsx } = verifyAndApplyComponentPatch(
      baseFiles["App.jsx"],
      baseVersionId,
      proposal.target,
      proposal.componentName,
      proposal.replacementSource
    )
    return localFiles(patchedJsx, baseFiles["styles.css"])
  } catch (error) {
    if (error instanceof ProposalValidationError) {
      throw error
    }
    if (error instanceof PatchError) {
      throw new ProposalValidationError(error.code, error.message)
    }
    throw error
  }
}

function updateStatusPublicPart(
  parts: PublicMessagePart[],
  data: Extract<PublicMessagePart, { type: "data-status" }>["data"]
): PublicMessagePart[] {
  const filtered = parts.filter((part) => part.type !== "data-status")
  const terminal = ["saved", "failed", "cancelled"].includes(data.status)
  return [
    ...filtered.map((part): PublicMessagePart => {
      if (!terminal || part.type !== "data-repair") return part
      const saved = data.status === "saved"
      return {
        type: "data-repair",
        data: {
          attempt: 1,
          state: saved ? "succeeded" : "failed",
          message: saved
            ? "已修复并保存"
            : data.status === "cancelled"
              ? "已取消修复"
              : "修复未成功，已保留上个版本",
        },
      }
    }),
    { type: "data-status", data },
  ]
}

function failedParts(
  parts: StoredMessageParts,
  reason: string,
  message?: string
): StoredMessageParts {
  return {
    publicParts: updateStatusPublicPart(parts.publicParts, {
      status: "failed",
      reason,
      message,
    }),
    execution:
      parts.execution &&
      pruneExecutionOnTerminal({ ...parts.execution, stopReason: reason }),
  }
}

function requestStatusOf(row: MessageRecord): RequestExecutionStatus {
  const exec = row.parts.execution
  return {
    requestId: row.requestId,
    status: row.status,
    ...(exec?.origin ? { origin: exec.origin } : {}),
    baseVersionId: exec?.baseVersionId ?? null,
    attempt: exec?.attempt ?? 0,
    candidateId: exec?.candidateId ?? null,
    versionId: row.versionId,
    proposal: row.status === "pending" ? (exec?.proposal ?? null) : null,
    ...(exec?.stopReason ? { stopReason: exec.stopReason } : {}),
  }
}

export function encodeProjectCursor(
  updatedAt: Date | string,
  id: string
): string {
  const payload = JSON.stringify({
    updatedAt: toIsoString(updatedAt),
    id,
  })
  return Buffer.from(payload, "utf8").toString("base64url")
}

export function decodeProjectCursor(
  cursor: string
): { updatedAt: Date; id: string } | null {
  try {
    const raw = Buffer.from(cursor, "base64url").toString("utf8")
    const parsed = JSON.parse(raw) as { updatedAt?: unknown; id?: unknown }
    if (typeof parsed.updatedAt !== "string" || typeof parsed.id !== "string") {
      return null
    }
    if (!isValidUuid(parsed.id)) {
      return null
    }
    const date = new Date(parsed.updatedAt)
    if (Number.isNaN(date.getTime())) {
      return null
    }
    return { updatedAt: date, id: parsed.id }
  } catch {
    return null
  }
}

export interface VersionsTx {
  lockVisitor: (visitorId: string) => Promise<void>
  reclaimExpiredInflightForVisitor: (
    visitorId: string,
    now: Date
  ) => Promise<void>
  hasInflightForVisitor: (visitorId: string) => Promise<boolean>
  findUserMessage: (
    projectId: string,
    requestId: string
  ) => Promise<MessageRecord | null>
  recentMessages: (projectId: string) => Promise<PublicMessage[]>
  insertProject: (input: {
    visitorId: string
    title: string
    currentVersionId: string | null
  }) => Promise<ProjectRecord>
  findProjectForVisitor: (
    projectId: string,
    visitorId: string,
    lock?: boolean
  ) => Promise<ProjectRecord | null>
  setProjectCurrentVersion: (
    projectId: string,
    versionId: string
  ) => Promise<ProjectRecord>
  conditionalUpdateCurrentVersion: (input: {
    projectId: string
    visitorId: string
    expectedCurrentVersionId: string | null
    nextVersionId: string
  }) => Promise<boolean>
  insertVersion: (input: {
    projectId: string
    parentId: string | null
    requestId: string
    files: AppFiles
    summary: string
  }) => Promise<VersionRecord>
  findVersionInProject: (
    projectId: string,
    versionId: string
  ) => Promise<VersionRecord | null>
  insertMessage: (input: {
    projectId: string
    requestId: string
    role: "user" | "assistant"
    parts: StoredMessageParts
    status: MessageStatus
    versionId: string | null
  }) => Promise<MessageRecord>
  lockAssistantMessage: (
    projectId: string,
    requestId: string
  ) => Promise<MessageRecord | null>
  updateMessage: (input: {
    id: string
    status: MessageStatus
    parts: StoredMessageParts
    versionId?: string | null
  }) => Promise<MessageRecord>
}

export interface VersionsRepository {
  withTransaction: <T>(
    fn: (tx: VersionsTx, visitorBusy: boolean) => Promise<T>,
    visitor?: { id: string; now: () => Date }
  ) => Promise<T>
  listProjects: (input: {
    visitorId: string
    cursor?: { updatedAt: Date; id: string } | null
    limit: number
  }) => Promise<ProjectRecord[]>
  findProjectForVisitor: (
    projectId: string,
    visitorId: string
  ) => Promise<ProjectRecord | null>
  listVersionSummaries: (projectId: string) => Promise<VersionSummaryRecord[]>
  findVersionInProject: (
    projectId: string,
    versionId: string
  ) => Promise<VersionRecord | null>
  listMessages: (projectId: string) => Promise<MessageRecord[]>
  findAssistantMessage: (
    projectId: string,
    requestId: string
  ) => Promise<MessageRecord | null>
  markInflightMessageTimedOut: (input: {
    id: string
    status: MessageStatus
    attempt: 0 | 1
    expiresAt: string
    parts: StoredMessageParts
  }) => Promise<MessageRecord | null>
}

type DrizzleTxClient = Parameters<Parameters<Database["transaction"]>[0]>[0]

function wrapDrizzleTx(tx: DrizzleTxClient): VersionsTx {
  const inflight = (visitorId: string) =>
    and(
      eq(projects.visitorId, visitorId),
      eq(messages.role, "assistant"),
      inArray(messages.status, ["generating", "repairing"])
    )
  return {
    async lockVisitor(visitorId) {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(
        hashtext('atoms_visitor_a:' || ${visitorId}),
        hashtext('atoms_visitor_b:' || ${visitorId})
      )`)
    },
    async reclaimExpiredInflightForVisitor(visitorId, now) {
      const rows = await tx
        .select({ id: messages.id, parts: messages.parts })
        .from(messages)
        .innerJoin(projects, eq(messages.projectId, projects.id))
        .where(inflight(visitorId))
        .for("update", { of: messages })
      for (const row of rows) {
        const expiresAt = row.parts.execution?.expiresAt
        if (expiresAt && Date.parse(expiresAt) <= now.getTime()) {
          await tx
            .update(messages)
            .set({
              status: "failed",
              parts: failedParts(row.parts, "EXECUTION_TIMEOUT"),
            })
            .where(eq(messages.id, row.id))
        }
      }
    },
    async hasInflightForVisitor(visitorId) {
      const rows = await tx
        .select({ id: messages.id })
        .from(messages)
        .innerJoin(projects, eq(messages.projectId, projects.id))
        .where(inflight(visitorId))
        .limit(1)
      return rows.length !== 0
    },
    async findUserMessage(projectId, requestId) {
      const [row] = await tx
        .select()
        .from(messages)
        .where(
          and(
            eq(messages.projectId, projectId),
            eq(messages.requestId, requestId),
            eq(messages.role, "user")
          )
        )
        .limit(1)
      return row ?? null
    },
    async recentMessages(projectId) {
      const rows = await tx
        .select()
        .from(messages)
        .where(eq(messages.projectId, projectId))
        .orderBy(
          desc(messages.createdAt),
          asc(messages.role),
          desc(messages.id)
        )
        .limit(4)
      return rows.reverse().map(toPublicMessage)
    },
    async insertProject(input) {
      const [row] = await tx
        .insert(projects)
        .values({
          visitorId: input.visitorId,
          title: input.title,
          currentVersionId: input.currentVersionId,
        })
        .returning()
      return row
    },

    async findProjectForVisitor(projectId, visitorId, lock) {
      const query = tx
        .select()
        .from(projects)
        .where(
          and(eq(projects.id, projectId), eq(projects.visitorId, visitorId))
        )
        .limit(1)
      const rows = await (lock ? query.for("no key update") : query)
      return rows.at(0) ?? null
    },

    async setProjectCurrentVersion(projectId, versionId) {
      const [row] = await tx
        .update(projects)
        .set({
          currentVersionId: versionId,
          updatedAt: sql`now()`,
        })
        .where(eq(projects.id, projectId))
        .returning()
      return row
    },

    async conditionalUpdateCurrentVersion(input) {
      const result = await tx.execute(sql`
        UPDATE projects
        SET current_version_id = ${input.nextVersionId}::uuid, updated_at = now()
        WHERE id = ${input.projectId}::uuid
          AND visitor_id = ${input.visitorId}::uuid
          AND current_version_id IS NOT DISTINCT FROM ${input.expectedCurrentVersionId}::uuid
        RETURNING id
      `)
      return (result.rowCount ?? result.rows.length) > 0
    },

    async insertVersion(input) {
      const [row] = await tx
        .insert(versions)
        .values({
          projectId: input.projectId,
          parentId: input.parentId,
          requestId: input.requestId,
          files: input.files,
          summary: input.summary,
        })
        .returning()
      return row
    },

    async findVersionInProject(projectId, versionId) {
      const rows = await tx
        .select()
        .from(versions)
        .where(
          and(eq(versions.id, versionId), eq(versions.projectId, projectId))
        )
        .limit(1)
      return rows.at(0) ?? null
    },

    async insertMessage(input) {
      const [row] = await tx
        .insert(messages)
        .values({
          projectId: input.projectId,
          requestId: input.requestId,
          role: input.role,
          parts: input.parts,
          status: input.status,
          versionId: input.versionId,
        })
        .returning()
      return row
    },

    async lockAssistantMessage(projectId, requestId) {
      const rows = await tx
        .select()
        .from(messages)
        .where(
          and(
            eq(messages.projectId, projectId),
            eq(messages.requestId, requestId),
            eq(messages.role, "assistant")
          )
        )
        .for("update")
        .limit(1)
      return rows.at(0) ?? null
    },

    async updateMessage(input) {
      const updateSet: {
        status: MessageStatus
        parts: StoredMessageParts
        versionId?: string | null
      } = {
        status: input.status,
        parts: input.parts,
      }
      if (input.versionId !== undefined) {
        updateSet.versionId = input.versionId
      }
      const [row] = await tx
        .update(messages)
        .set(updateSet)
        .where(eq(messages.id, input.id))
        .returning()
      return row
    },
  }
}

export function createDrizzleRepository(db: Database): VersionsRepository {
  return {
    async withTransaction(fn, visitor) {
      return db.transaction(async (client) => {
        const tx = wrapDrizzleTx(client)
        if (!visitor) return fn(tx, false)
        await tx.lockVisitor(visitor.id)
        await tx.reclaimExpiredInflightForVisitor(visitor.id, visitor.now())
        return fn(tx, await tx.hasInflightForVisitor(visitor.id))
      })
    },

    async listProjects(input) {
      const conditions = [eq(projects.visitorId, input.visitorId)]
      if (input.cursor) {
        const cursorCondition = or(
          lt(projects.updatedAt, input.cursor.updatedAt),
          and(
            eq(projects.updatedAt, input.cursor.updatedAt),
            lt(projects.id, input.cursor.id)
          )
        )
        if (cursorCondition) {
          conditions.push(cursorCondition)
        }
      }

      return db
        .select()
        .from(projects)
        .where(and(...conditions))
        .orderBy(desc(projects.updatedAt), desc(projects.id))
        .limit(input.limit)
    },

    async findProjectForVisitor(projectId, visitorId) {
      const rows = await db
        .select()
        .from(projects)
        .where(
          and(eq(projects.id, projectId), eq(projects.visitorId, visitorId))
        )
        .limit(1)
      return rows.at(0) ?? null
    },

    async listVersionSummaries(projectId) {
      return db
        .select({
          id: versions.id,
          projectId: versions.projectId,
          parentId: versions.parentId,
          requestId: versions.requestId,
          summary: versions.summary,
          createdAt: versions.createdAt,
        })
        .from(versions)
        .where(eq(versions.projectId, projectId))
        .orderBy(desc(versions.createdAt), desc(versions.id))
    },

    async findVersionInProject(projectId, versionId) {
      const rows = await db
        .select()
        .from(versions)
        .where(
          and(eq(versions.id, versionId), eq(versions.projectId, projectId))
        )
        .limit(1)
      return rows.at(0) ?? null
    },

    async listMessages(projectId) {
      return db
        .select()
        .from(messages)
        .where(eq(messages.projectId, projectId))
        .orderBy(
          asc(messages.createdAt),
          sql`CASE WHEN ${messages.role} = 'user' THEN 0 ELSE 1 END`,
          asc(messages.id)
        )
    },

    async findAssistantMessage(projectId, requestId) {
      const rows = await db
        .select()
        .from(messages)
        .where(
          and(
            eq(messages.projectId, projectId),
            eq(messages.requestId, requestId),
            eq(messages.role, "assistant")
          )
        )
        .limit(1)
      return rows.at(0) ?? null
    },

    async markInflightMessageTimedOut(input) {
      const rows = await db
        .update(messages)
        .set({
          status: "failed",
          parts: input.parts,
        })
        .where(
          and(
            eq(messages.id, input.id),
            eq(messages.status, input.status),
            sql`${messages.parts} #>> '{execution,attempt}' = ${String(input.attempt)}`,
            sql`${messages.parts} #>> '{execution,expiresAt}' = ${input.expiresAt}`
          )
        )
        .returning()
      return rows.at(0) ?? null
    },
  }
}

export type CreateProjectInput = {
  visitorId: string
  title?: string
  seedId?: string
}

export type ListProjectsInput = {
  visitorId: string
  cursor?: string | null
  limit?: number
}

export type ListProjectsResult = {
  projects: ProjectSummary[]
  nextCursor: string | null
}

export type GetProjectDetailInput = {
  visitorId: string
  projectId: string
  versionId?: string | null
  requestId?: string | null
}

export type ProjectDetailResult = {
  project: ProjectSummary
  version: VersionSnapshot | null
  versions: VersionSummary[]
  messages: PublicMessage[]
  requestStatus?: RequestExecutionStatus | null
}

export type CreateRestoreProposalInput = RestoreRequest & {
  visitorId: string
  projectId: string
}

export type ConfirmCandidateInput = {
  visitorId: string
  projectId: string
  ref: CandidateRef
  outcome: "ready" | "failed"
}

export type ConfirmCandidateResult =
  | Exclude<ConfirmVersionResponse, { status: "conflict" }>
  | {
      status: "conflict"
      code: "STALE_OR_MISMATCHED_CANDIDATE" | "VERSION_CONFLICT"
    }

type ConfirmationReceipt =
  | Exclude<ConfirmCandidateResult, { status: "saved" }>
  | { status: "saved"; versionId: string; files: AppFiles }
  | { status: "saved"; versionId: string; idempotent: true }

export type BeginChatTurnInput = ChatRequest & {
  visitorId: string
  ensureModel?: () => void
}

export type BeginChatTurnResult =
  | {
      action: "replay"
      requestStatus: RequestExecutionStatus
      assistantMessage: PublicMessage
    }
  | {
      action: "start"
      execution: ServerExecutionRecord
      expiresAt: string
      baseVersion: VersionSnapshot | null
      history: PublicMessage[]
    }

export type InflightRef = {
  visitorId: string
  projectId: string
  requestId: string
  baseVersionId: string | null
  attempt: 0 | 1
  expiresAt: string
}

export type InflightProgress = {
  intent?: ServerExecutionRecord["intent"]
  plan?: string[]
  parts?: PublicMessagePart[]
  reserveModelCall?: boolean
  inputTokens?: number
  outputTokens?: number
  durationMs?: number
}

export type ClaimRepairSlotInput = {
  visitorId: string
  projectId: string
  incoming: CandidateRef
  codeRelated?: boolean
  withinScope?: boolean
  ensureModel?: () => void
  diagnostic: Diagnostic
  budgetAvailable?: boolean
  ttlMs?: number
}

export type ClaimRepairSlotResult =
  | { action: "ignore" }
  | { action: "stop"; stopReason: string }
  | {
      action: "repair"
      requestId: string
      baseVersionId: string | null
      attempt: 1
      failedProposal: StagedProposal
      baseVersion: VersionSnapshot | null
      diagnostic: Diagnostic
      expiresAt: string
      execution: ServerExecutionRecord
    }

export type CancelRequestInput = {
  visitorId: string
  projectId: string
  requestId: string
}

export type CancelRequestResult = {
  status: MessageStatus
  versionId: string | null
}

export type VersionsServiceDeps = {
  repo: VersionsRepository
  getSeed?: (
    seedId: string
  ) => SeedDefinition | null | Promise<SeedDefinition | null>
  materializeProposal?: typeof materializeProposalFiles
  now?: () => Date
  generateId?: () => string
}

function validateOptionalTitle(rawTitle: string | undefined): string | null {
  if (rawTitle === undefined) {
    return null
  }
  const trimmed = rawTitle.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_TITLE_LENGTH) {
    throw new VersionsServiceError(
      400,
      "INVALID_TITLE",
      `Project title must be between 1 and ${MAX_TITLE_LENGTH} characters`
    )
  }
  return trimmed
}

function assertUuidParam(value: string, code: string, label: string): void {
  if (!isValidUuid(value)) {
    throw new VersionsServiceError(400, code, `${label} must be a valid UUID`)
  }
}

function uniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== "object") return false
  if ("code" in error && error.code === "23505") return true
  return (
    "cause" in error && error.cause !== error && uniqueViolation(error.cause)
  )
}

function matchesBinding(exec: ServerExecutionRecord, proposal: StagedProposal) {
  if (proposal.kind !== exec.targetKind) return false
  const selection = exec.boundSelection
  if (proposal.kind === "app") return !selection
  if (
    !selection ||
    proposal.target.baseVersionId !== exec.baseVersionId ||
    proposal.target.start !== selection.start ||
    proposal.target.end !== selection.end ||
    proposal.target.originalSource !== selection.originalSource
  )
    return false
  return proposal.kind === "element"
    ? selection.kind === "element" &&
        proposal.elementId === selection.elementId &&
        proposal.scope === selection.scope
    : selection.kind === "component" &&
        proposal.componentId === selection.componentId &&
        proposal.componentName === selection.componentName
}

function matchesCandidate(row: MessageRecord, ref: CandidateRef) {
  const exec = row.parts.execution
  return (
    row.requestId === ref.requestId &&
    exec?.baseVersionId === ref.baseVersionId &&
    exec.attempt === ref.attempt &&
    exec.candidateId === ref.candidateId
  )
}

async function requireProject(
  tx: VersionsTx,
  input: { visitorId: string; projectId: string },
  lock = false
) {
  const project = await tx.findProjectForVisitor(
    input.projectId,
    input.visitorId,
    lock
  )
  if (!project)
    throw new VersionsServiceError(
      404,
      "PROJECT_NOT_FOUND",
      "Project not found"
    )
  return project
}

async function loadBaseVersion(tx: VersionsTx, project: ProjectRecord) {
  if (project.currentVersionId === null) return null
  const row = await tx.findVersionInProject(
    project.id,
    project.currentVersionId
  )
  if (!row)
    throw new VersionsServiceError(
      409,
      "VERSION_CONFLICT",
      "基础版本已失效，请刷新后重试。"
    )
  return toVersionSnapshot(row)
}

function requireVisitorAvailable(busy: boolean) {
  if (busy)
    throw new VersionsServiceError(
      429,
      "VISITOR_BUSY",
      "仍有生成任务进行中，请稍后重试。"
    )
}

function applyProgress(
  parts: StoredMessageParts,
  exec: ServerExecutionRecord,
  progress: InflightProgress
): Required<StoredMessageParts> {
  const publicParts = [...parts.publicParts]
  const toolNames = [...exec.toolNames]
  for (const part of progress.parts ?? []) {
    if (part.type === "data-tool") {
      const prev = publicParts.findIndex(
        (p) =>
          p.type === "data-tool" && p.data.toolCallId === part.data.toolCallId
      )
      if (prev >= 0) publicParts.splice(prev, 1)
      else toolNames.push(part.data.toolName)
    }
    publicParts.push(part)
  }
  const modelCallCount =
    (exec.modelCallCount ?? 0) + Number(progress.reserveModelCall ?? false)
  if (modelCallCount > (exec.maxModelCalls ?? MAX_MODEL_CALLS)) {
    throw new VersionsServiceError(
      429,
      "MODEL_BUDGET_EXHAUSTED",
      "本轮模型调用次数已达上限。"
    )
  }
  return {
    publicParts,
    execution: {
      ...exec,
      ...(progress.intent ? { intent: progress.intent } : {}),
      ...(progress.plan ? { plan: progress.plan } : {}),
      toolNames,
      modelCallCount,
      totalInputTokens:
        (exec.totalInputTokens ?? 0) + (progress.inputTokens ?? 0),
      totalOutputTokens:
        (exec.totalOutputTokens ?? 0) + (progress.outputTokens ?? 0),
      durationMs: (exec.durationMs ?? 0) + (progress.durationMs ?? 0),
    },
  }
}

export function createVersionsService(deps: VersionsServiceDeps) {
  const resolveSeed = deps.getSeed ?? loadDefaultSeed
  const materialize = deps.materializeProposal ?? materializeProposalFiles
  const now = deps.now ?? (() => new Date())
  const generateId = deps.generateId ?? (() => randomUUID())

  async function withVisitor<T>(
    visitorId: string,
    fn: (tx: VersionsTx, busy: boolean) => Promise<T>
  ) {
    try {
      return await deps.repo.withTransaction(fn, { id: visitorId, now })
    } catch (error) {
      if (uniqueViolation(error))
        throw new VersionsServiceError(
          409,
          "REQUEST_CONFLICT",
          "请求已存在或另一个请求正在执行。"
        )
      throw error
    }
  }

  // Lock the assistant before the project, as in confirmation. A stale callback
  // must never fail a different attempt, even when it carries the same request ID.
  async function transition(
    ref: InflightRef,
    progress: InflightProgress,
    next:
      | { status: "pending"; proposal: StagedProposal }
      | { status: "answered"; text: string }
      | { status: "failed"; reason: string; message: string }
      | { status: "progress" }
  ) {
    const row = await deps.repo.withTransaction(async (tx) => {
      await requireProject(tx, ref)
      const assistant = await tx.lockAssistantMessage(
        ref.projectId,
        ref.requestId
      )
      const exec = assistant?.parts.execution
      if (
        !assistant ||
        !exec ||
        assistant.status !== (ref.attempt === 0 ? "generating" : "repairing") ||
        exec.attempt !== ref.attempt ||
        exec.expiresAt !== ref.expiresAt ||
        exec.baseVersionId !== ref.baseVersionId
      ) {
        throw new VersionsServiceError(
          409,
          assistant?.status === "cancelled"
            ? "CANCELLED_BY_USER"
            : "STALE_ATTEMPT",
          "请求已结束或已被替换。"
        )
      }
      const project = await requireProject(tx, ref, true)
      const deadline = exec.requestDeadlineAt
        ? Math.min(
            Date.parse(exec.requestDeadlineAt),
            Date.parse(ref.expiresAt)
          )
        : Date.parse(ref.expiresAt)
      const expired = deadline <= now().getTime()
      const conflict = project.currentVersionId !== ref.baseVersionId
      if (expired || conflict) {
        const reason = conflict ? "VERSION_CONFLICT" : "EXECUTION_TIMEOUT"
        return tx.updateMessage({
          id: assistant.id,
          status: "failed",
          parts: failedParts(assistant.parts, reason),
        })
      }
      const parts = applyProgress(assistant.parts, exec, progress)
      if (next.status === "progress")
        return tx.updateMessage({
          id: assistant.id,
          status: assistant.status,
          parts,
        })
      if (next.status === "failed")
        return tx.updateMessage({
          id: assistant.id,
          status: "failed",
          parts: failedParts(parts, next.reason, next.message),
        })
      if (next.status === "pending") {
        if (!matchesBinding(exec, next.proposal))
          throw new VersionsServiceError(
            422,
            "SCOPE_MISMATCH",
            "提案超出授权范围。"
          )
        parts.execution = {
          ...parts.execution,
          candidateId: generateId(),
          proposal: next.proposal,
          failedProposal: null,
          diagnostic: null,
        }
      } else {
        if (ref.attempt !== 0)
          throw new VersionsServiceError(
            409,
            "INVALID_ATTEMPT",
            "修复必须生成新候选。"
          )
        parts.publicParts.push({ type: "text", text: next.text })
        parts.execution = pruneExecutionOnTerminal(parts.execution)
      }
      parts.publicParts = updateStatusPublicPart(parts.publicParts, {
        status: next.status,
      })
      return tx.updateMessage({ id: assistant.id, status: next.status, parts })
    })
    if (row.status === "failed" && next.status !== "failed") {
      const reason = row.parts.execution?.stopReason ?? "EXECUTION_TIMEOUT"
      throw new VersionsServiceError(
        409,
        reason,
        reason === "VERSION_CONFLICT"
          ? "项目版本已更新，请刷新后重试。"
          : "本轮请求已超时。"
      )
    }
    return row
  }

  return {
    async beginChatTurn(
      input: BeginChatTurnInput
    ): Promise<BeginChatTurnResult> {
      const {
        visitorId,
        projectId,
        requestId,
        baseVersionId,
        message,
        selection,
        readOnly = false,
      } = input
      assertUuidParam(visitorId, "INVALID_VISITOR_ID", "visitorId")
      assertUuidParam(projectId, "INVALID_PROJECT_ID", "projectId")
      assertUuidParam(requestId, "INVALID_REQUEST_ID", "requestId")
      const inputHash = computeInputHash({
        baseVersionId,
        message,
        selection,
        readOnly,
      })
      return withVisitor(visitorId, async (tx, busy) => {
        await requireProject(tx, input)
        const previous = await tx.lockAssistantMessage(projectId, requestId)
        if (previous) {
          if (previous.parts.execution?.inputHash !== inputHash)
            throw new VersionsServiceError(
              409,
              "REQUEST_CONFLICT",
              "该请求编号已用于其他内容。"
            )
          return {
            action: "replay",
            requestStatus: requestStatusOf(previous),
            assistantMessage: toPublicMessage(previous),
          }
        }
        requireVisitorAvailable(busy)
        const project = await requireProject(tx, input, true)
        if (baseVersionId !== project.currentVersionId)
          throw new VersionsServiceError(
            409,
            "VERSION_CONFLICT",
            "项目版本已更新，请刷新后重试。"
          )
        const baseVersion = await loadBaseVersion(tx, project)
        if (selection) {
          if (!baseVersion)
            throw new VersionsServiceError(
              400,
              "INVALID_SELECTION",
              "首次创建时不能附带选区。"
            )
          const result = verifySelectionOnServer(
            baseVersion.files["App.jsx"],
            baseVersion.id,
            selection,
            { componentsEnabled: isComponentsFeatureEnabled() }
          )
          if (!result.ok)
            throw new VersionsServiceError(
              result.status,
              result.code,
              result.message
            )
        }
        input.ensureModel?.()
        const history = await tx.recentMessages(projectId)
        const start = now().getTime()
        const expiresAt = new Date(start + ATTEMPT_TTL_MS).toISOString()
        const execution: ServerExecutionRecord = {
          baseVersionId,
          inputHash,
          origin: "generate",
          targetKind: selection?.kind ?? "app",
          boundSelection: selection,
          originalPrompt: message,
          attempt: 0,
          candidateId: null,
          toolNames: [],
          modelCallCount: 0,
          maxModelCalls: MAX_MODEL_CALLS,
          durationMs: 0,
          totalInputTokens: 0,
          totalOutputTokens: 0,
          requestDeadlineAt: new Date(start + REQUEST_TTL_MS).toISOString(),
          expiresAt,
        }
        await tx.insertMessage({
          projectId,
          requestId,
          role: "user",
          parts: { publicParts: [{ type: "text", text: message }] },
          status: "answered",
          versionId: null,
        })
        await tx.insertMessage({
          projectId,
          requestId,
          role: "assistant",
          parts: {
            publicParts: [
              { type: "data-status", data: { status: "generating" } },
            ],
            execution,
          },
          status: "generating",
          versionId: null,
        })
        return { action: "start", execution, expiresAt, baseVersion, history }
      })
    },

    async updateInflightProgress(ref: InflightRef, progress: InflightProgress) {
      await transition(ref, progress, { status: "progress" })
    },

    async stageProposal(
      ref: InflightRef,
      proposal: StagedProposal,
      progress: InflightProgress = {}
    ): Promise<CandidateRef> {
      const row = await transition(ref, progress, {
        status: "pending",
        proposal,
      })
      const candidateId = row.parts.execution?.candidateId
      if (!candidateId)
        throw new VersionsServiceError(409, "STALE_ATTEMPT", "候选已失效。")
      return {
        requestId: ref.requestId,
        baseVersionId: ref.baseVersionId,
        attempt: ref.attempt,
        candidateId,
      }
    },

    async completeReadOnlyTurn(
      ref: InflightRef,
      text: string,
      progress: InflightProgress = {}
    ) {
      await transition(ref, progress, { status: "answered", text })
    },

    async failInflightTurn(
      ref: InflightRef,
      reason: string,
      message: string,
      progress: InflightProgress = {}
    ) {
      const row = await transition(ref, progress, {
        status: "failed",
        reason,
        message,
      })
      return row.parts.execution?.stopReason ?? reason
    },

    async getRequestStatus(input: CancelRequestInput) {
      const project = await deps.repo.findProjectForVisitor(
        input.projectId,
        input.visitorId
      )
      if (!project)
        throw new VersionsServiceError(
          404,
          "PROJECT_NOT_FOUND",
          "Project not found"
        )
      const msg = await deps.repo.findAssistantMessage(
        input.projectId,
        input.requestId
      )
      if (!msg)
        throw new VersionsServiceError(
          404,
          "REQUEST_NOT_FOUND",
          "Request not found"
        )
      return requestStatusOf(msg)
    },

    async createProject(input: CreateProjectInput): Promise<ProjectSummary> {
      assertUuidParam(input.visitorId, "INVALID_VISITOR_ID", "visitorId")
      const validatedTitle = validateOptionalTitle(input.title)

      if (input.seedId !== undefined) {
        const seed = await resolveSeed?.(input.seedId)
        if (!seed) {
          throw new VersionsServiceError(
            400,
            "INVALID_SEED_ID",
            `Unknown seedId: ${input.seedId}`
          )
        }

        const resolvedTitle = validatedTitle ?? seed.title
        const seedRequestId = generateId()
        const clonedFiles: AppFiles = {
          "App.jsx": seed.files["App.jsx"],
          "styles.css": seed.files["styles.css"],
        }

        const project = await deps.repo.withTransaction(async (tx) => {
          const createdProject = await tx.insertProject({
            visitorId: input.visitorId,
            title: resolvedTitle,
            currentVersionId: null,
          })

          const initialVersion = await tx.insertVersion({
            projectId: createdProject.id,
            parentId: null,
            requestId: seedRequestId,
            files: clonedFiles,
            summary: seed.summary,
          })

          const updatedProject = await tx.setProjectCurrentVersion(
            createdProject.id,
            initialVersion.id
          )

          await tx.insertMessage({
            projectId: createdProject.id,
            requestId: seedRequestId,
            role: "user",
            parts: {
              publicParts: [{ type: "text", text: seed.prompt }],
            },
            status: "saved",
            versionId: initialVersion.id,
          })

          const seedExecution: ServerExecutionRecord = {
            baseVersionId: null,
            inputHash: computeInputHash({
              seedId: seed.id,
              prompt: seed.prompt,
            }),
            origin: "generate",
            intent: "create",
            targetKind: "app",
            attempt: 0,
            candidateId: null,
            toolNames: [],
          }

          await tx.insertMessage({
            projectId: createdProject.id,
            requestId: seedRequestId,
            role: "assistant",
            parts: {
              publicParts: [
                { type: "text", text: seed.summary },
                {
                  type: "data-status",
                  data: { status: "saved", versionId: initialVersion.id },
                },
              ],
              execution: seedExecution,
            },
            status: "saved",
            versionId: initialVersion.id,
          })

          return updatedProject
        })

        return toProjectSummary(project)
      }

      const resolvedTitle = validatedTitle ?? DEFAULT_UNTITLED_PROJECT_TITLE
      const project = await deps.repo.withTransaction(async (tx) =>
        tx.insertProject({
          visitorId: input.visitorId,
          title: resolvedTitle,
          currentVersionId: null,
        })
      )
      return toProjectSummary(project)
    },

    async listProjects(input: ListProjectsInput): Promise<ListProjectsResult> {
      assertUuidParam(input.visitorId, "INVALID_VISITOR_ID", "visitorId")

      const rawLimit = input.limit ?? DEFAULT_LIST_LIMIT
      if (
        !Number.isInteger(rawLimit) ||
        rawLimit < 1 ||
        rawLimit > MAX_LIST_LIMIT
      ) {
        throw new VersionsServiceError(
          400,
          "INVALID_LIMIT",
          `limit must be an integer between 1 and ${MAX_LIST_LIMIT}`
        )
      }

      let decodedCursor: { updatedAt: Date; id: string } | null = null
      if (input.cursor) {
        decodedCursor = decodeProjectCursor(input.cursor)
        if (!decodedCursor) {
          throw new VersionsServiceError(
            400,
            "INVALID_CURSOR",
            "Invalid pagination cursor"
          )
        }
      }

      const rows = await deps.repo.listProjects({
        visitorId: input.visitorId,
        cursor: decodedCursor,
        limit: rawLimit + 1,
      })

      const hasMore = rows.length > rawLimit
      const page = hasMore ? rows.slice(0, rawLimit) : rows
      const lastItem = page.at(-1)
      const nextCursor =
        hasMore && lastItem
          ? encodeProjectCursor(lastItem.updatedAt, lastItem.id)
          : null

      return {
        projects: page.map(toProjectSummary),
        nextCursor,
      }
    },

    async getProjectDetail(
      input: GetProjectDetailInput
    ): Promise<ProjectDetailResult | null> {
      assertUuidParam(input.visitorId, "INVALID_VISITOR_ID", "visitorId")
      assertUuidParam(input.projectId, "INVALID_PROJECT_ID", "projectId")
      if (input.versionId) {
        assertUuidParam(input.versionId, "INVALID_VERSION_ID", "versionId")
      }
      if (input.requestId) {
        assertUuidParam(input.requestId, "INVALID_REQUEST_ID", "requestId")
      }

      const project = await deps.repo.findProjectForVisitor(
        input.projectId,
        input.visitorId
      )
      if (!project) {
        return null
      }

      const targetVersionId = input.versionId ?? project.currentVersionId
      let versionSnapshot: VersionSnapshot | null = null
      if (targetVersionId) {
        const versionRow = await deps.repo.findVersionInProject(
          project.id,
          targetVersionId
        )
        if (!versionRow) {
          if (input.versionId) {
            throw new VersionsServiceError(
              404,
              "VERSION_NOT_FOUND",
              "Version not found in project"
            )
          }
        } else {
          versionSnapshot = toVersionSnapshot(versionRow)
        }
      }

      const [versionSummaries, messageRows] = await Promise.all([
        deps.repo.listVersionSummaries(project.id),
        deps.repo.listMessages(project.id),
      ])

      const updatedMessageRows = [...messageRows]
      let requestStatus: RequestExecutionStatus | null | undefined

      if (input.requestId) {
        let assistantRow =
          updatedMessageRows.find(
            (row) =>
              row.requestId === input.requestId && row.role === "assistant"
          ) ??
          (await deps.repo.findAssistantMessage(project.id, input.requestId))

        if (!assistantRow) {
          requestStatus = null
        } else {
          const exec = assistantRow.parts.execution
          const isInflight =
            assistantRow.status === "generating" ||
            assistantRow.status === "repairing"
          const expiresAtMs = exec?.expiresAt
            ? Date.parse(exec.expiresAt)
            : Number.NaN

          if (isInflight && exec?.expiresAt && expiresAtMs <= now().getTime()) {
            const timedOutRow = await deps.repo.markInflightMessageTimedOut({
              id: assistantRow.id,
              status: assistantRow.status,
              attempt: exec.attempt,
              expiresAt: exec.expiresAt,
              parts: failedParts(assistantRow.parts, "EXECUTION_TIMEOUT"),
            })

            if (timedOutRow) {
              assistantRow = timedOutRow
            } else {
              const refreshed = await deps.repo.findAssistantMessage(
                project.id,
                input.requestId
              )
              if (refreshed) {
                assistantRow = refreshed
              }
            }

            const resolvedRow = assistantRow
            const existingIdx = updatedMessageRows.findIndex(
              (row) => row.id === resolvedRow.id
            )
            if (existingIdx !== -1) {
              updatedMessageRows[existingIdx] = resolvedRow
            }
          }

          requestStatus = requestStatusOf(assistantRow)
        }
      }

      return {
        project: toProjectSummary(project),
        version: versionSnapshot,
        versions: versionSummaries.map(toVersionSummary),
        messages: updatedMessageRows.map(toPublicMessage),
        ...(input.requestId ? { requestStatus } : {}),
      }
    },

    // baseVersion is the server-owned snapshot returned by beginChatTurn.
    async getParentVersionDiff(baseVersion: VersionSnapshot) {
      const parent = baseVersion.parentId
        ? await deps.repo.findVersionInProject(
            baseVersion.projectId,
            baseVersion.parentId
          )
        : null
      const diff = computeVersionDiffSummary(
        baseVersion,
        parent ? toVersionSnapshot(parent) : null
      )
      if (baseVersion.parentId && !parent)
        diff.summaryText = "未找到同一项目的父版本，无法比较版本差异。"
      return diff
    },

    async createRestoreProposal(
      input: CreateRestoreProposalInput
    ): Promise<RestoreProposalResponse> {
      const {
        visitorId,
        projectId,
        requestId,
        baseVersionId,
        sourceVersionId,
      } = input
      assertUuidParam(visitorId, "INVALID_VISITOR_ID", "visitorId")
      assertUuidParam(projectId, "INVALID_PROJECT_ID", "projectId")
      assertUuidParam(requestId, "INVALID_REQUEST_ID", "requestId")
      if (baseVersionId !== null)
        assertUuidParam(
          baseVersionId,
          "INVALID_BASE_VERSION_ID",
          "baseVersionId"
        )
      assertUuidParam(
        sourceVersionId,
        "INVALID_SOURCE_VERSION_ID",
        "sourceVersionId"
      )
      const inputHash = computeInputHash({
        origin: "restore",
        baseVersionId,
        sourceVersionId,
      })
      return withVisitor(visitorId, async (tx, busy) => {
        await requireProject(tx, input)
        const previous = await tx.lockAssistantMessage(projectId, requestId)
        const project = await requireProject(tx, input, true)
        if (project.currentVersionId !== baseVersionId)
          throw new VersionsServiceError(
            409,
            "VERSION_CONFLICT",
            "项目版本已更新，请刷新后重试。"
          )
        if (previous) {
          const exec = previous.parts.execution
          if (
            previous.status !== "pending" ||
            exec?.origin !== "restore" ||
            exec.inputHash !== inputHash ||
            !exec.candidateId ||
            exec.proposal?.kind !== "app"
          )
            throw new VersionsServiceError(
              409,
              "REQUEST_CONFLICT",
              "该请求已结束或已用于其他内容。"
            )
          return {
            ref: {
              requestId,
              baseVersionId,
              attempt: 0,
              candidateId: exec.candidateId,
            },
            proposal: exec.proposal,
            sourceVersionId,
            assistantMessage: toPublicMessage(previous),
          }
        }
        requireVisitorAvailable(busy)
        const source = await tx.findVersionInProject(projectId, sourceVersionId)
        if (!source)
          throw new VersionsServiceError(
            404,
            "VERSION_NOT_FOUND",
            "Version not found in project"
          )
        const summary = `恢复至历史版本 ${source.id.slice(0, 8)}`
        const proposal: StagedProposal = {
          kind: "app",
          files: source.files,
          summary,
        }
        const ref: CandidateRef = {
          requestId,
          baseVersionId,
          attempt: 0,
          candidateId: generateId(),
        }
        await tx.insertMessage({
          projectId,
          requestId,
          role: "user",
          status: "answered",
          versionId: null,
          parts: { publicParts: [{ type: "text", text: summary }] },
        })
        const assistant = await tx.insertMessage({
          projectId,
          requestId,
          role: "assistant",
          status: "pending",
          versionId: null,
          parts: {
            publicParts: [
              {
                type: "text",
                text: `${summary}，仅恢复源码，保留当前应用数据。`,
              },
              { type: "data-status", data: { status: "pending" } },
            ],
            execution: {
              baseVersionId,
              inputHash,
              origin: "restore",
              targetKind: "app",
              attempt: ref.attempt,
              candidateId: ref.candidateId,
              proposal,
              toolNames: [],
            },
          },
        })
        return {
          ref,
          proposal,
          sourceVersionId,
          assistantMessage: toPublicMessage(assistant),
        }
      })
    },

    async confirmCandidate(
      input: ConfirmCandidateInput
    ): Promise<ConfirmationReceipt> {
      assertUuidParam(input.visitorId, "INVALID_VISITOR_ID", "visitorId")
      assertUuidParam(input.projectId, "INVALID_PROJECT_ID", "projectId")
      assertUuidParam(input.ref.requestId, "INVALID_REQUEST_ID", "requestId")
      if (input.ref.baseVersionId !== null) {
        assertUuidParam(
          input.ref.baseVersionId,
          "INVALID_BASE_VERSION_ID",
          "baseVersionId"
        )
      }

      try {
        return await deps.repo.withTransaction(async (tx) => {
          const project = await tx.findProjectForVisitor(
            input.projectId,
            input.visitorId
          )
          if (!project) {
            throw new VersionsServiceError(
              404,
              "PROJECT_NOT_FOUND",
              "Project not found"
            )
          }

          const assistantMsg = await tx.lockAssistantMessage(
            input.projectId,
            input.ref.requestId
          )
          if (!assistantMsg) {
            return {
              status: "conflict" as const,
              code: "STALE_OR_MISMATCHED_CANDIDATE" as const,
            }
          }

          const exec = assistantMsg.parts.execution
          const refMatches =
            exec !== undefined && matchesCandidate(assistantMsg, input.ref)

          if (
            assistantMsg.status === "saved" &&
            refMatches &&
            assistantMsg.versionId &&
            input.outcome === "ready"
          ) {
            return {
              status: "saved" as const,
              versionId: assistantMsg.versionId,
              idempotent: true as const,
            }
          }

          if (assistantMsg.status !== "pending" || !refMatches) {
            return {
              status: "conflict" as const,
              code: "STALE_OR_MISMATCHED_CANDIDATE" as const,
            }
          }

          if (input.outcome === "failed") {
            const stopReason = exec.stopReason ?? "CANDIDATE_FAILED"
            await tx.updateMessage({
              id: assistantMsg.id,
              status: "failed",
              parts: failedParts(assistantMsg.parts, stopReason),
            })
            return { status: "failed" as const }
          }

          const proposal = exec.proposal
          if (!proposal) {
            throw new ProposalValidationError(
              "MISSING_STAGED_PROPOSAL",
              "Assistant message does not contain a staged proposal to commit"
            )
          }

          let baseFiles: AppFiles | null = null
          if (input.ref.baseVersionId !== null) {
            const baseVersion = await tx.findVersionInProject(
              input.projectId,
              input.ref.baseVersionId
            )
            if (!baseVersion) {
              throw new VersionConflictRollbackError()
            }
            baseFiles = baseVersion.files
          }

          const files = materialize(
            baseFiles,
            proposal,
            input.ref.baseVersionId
          )

          const newVersion = await tx.insertVersion({
            projectId: input.projectId,
            parentId: input.ref.baseVersionId,
            requestId: input.ref.requestId,
            files,
            summary: proposal.summary,
          })

          const moved = await tx.conditionalUpdateCurrentVersion({
            projectId: input.projectId,
            visitorId: input.visitorId,
            expectedCurrentVersionId: input.ref.baseVersionId,
            nextVersionId: newVersion.id,
          })

          if (!moved) {
            throw new VersionConflictRollbackError()
          }

          const prunedExec = pruneExecutionOnTerminal(exec)
          await tx.updateMessage({
            id: assistantMsg.id,
            status: "saved",
            versionId: newVersion.id,
            parts: {
              publicParts: updateStatusPublicPart(
                assistantMsg.parts.publicParts,
                { status: "saved", versionId: newVersion.id }
              ),
              execution: prunedExec,
            },
          })

          return {
            status: "saved" as const,
            versionId: newVersion.id,
            files,
          }
        })
      } catch (error) {
        if (
          error instanceof VersionConflictRollbackError ||
          uniqueViolation(error)
        ) {
          // The losing insert must roll back before we can persist its terminal status.
          await deps.repo.withTransaction(async (tx) => {
            await requireProject(tx, input)
            const row = await tx.lockAssistantMessage(
              input.projectId,
              input.ref.requestId
            )
            if (row?.status === "pending" && matchesCandidate(row, input.ref)) {
              await tx.updateMessage({
                id: row.id,
                status: "failed",
                parts: failedParts(
                  row.parts,
                  "VERSION_CONFLICT",
                  "项目版本已更新，请刷新后重试。"
                ),
              })
            }
          })
          return {
            status: "conflict",
            code: "VERSION_CONFLICT",
          }
        }
        throw error
      }
    },

    async claimRepairSlot(
      input: ClaimRepairSlotInput
    ): Promise<ClaimRepairSlotResult> {
      assertUuidParam(input.visitorId, "INVALID_VISITOR_ID", "visitorId")
      assertUuidParam(input.projectId, "INVALID_PROJECT_ID", "projectId")
      assertUuidParam(
        input.incoming.requestId,
        "INVALID_REQUEST_ID",
        "requestId"
      )
      if (input.incoming.baseVersionId !== null) {
        assertUuidParam(
          input.incoming.baseVersionId,
          "INVALID_BASE_VERSION_ID",
          "baseVersionId"
        )
      }

      return withVisitor(input.visitorId, async (tx, busy) => {
        await requireProject(tx, input)
        const assistantMsg = await tx.lockAssistantMessage(
          input.projectId,
          input.incoming.requestId
        )
        const exec = assistantMsg?.parts.execution
        if (
          assistantMsg?.status !== "pending" ||
          !exec?.candidateId ||
          !matchesCandidate(assistantMsg, input.incoming)
        ) {
          return { action: "ignore" }
        }
        const project = await requireProject(tx, input, true)
        if (project.currentVersionId !== input.incoming.baseVersionId)
          return { action: "ignore" }
        const start = now().getTime()
        const deadline = exec.requestDeadlineAt
          ? Date.parse(exec.requestDeadlineAt)
          : start + ATTEMPT_TTL_MS
        const modelCallCount = exec.modelCallCount ?? 0
        const maxModelCalls = Math.min(
          exec.maxModelCalls ?? MAX_MODEL_CALLS,
          MAX_MODEL_CALLS
        )
        const budgetAvailable =
          input.budgetAvailable !== false &&
          modelCallCount < maxModelCalls &&
          deadline > start
        // A restore is immutable. Skip loading source and inspecting client
        // diagnostics entirely, even if the caller reports a code error.
        const failedProposal = exec.origin === "generate" ? exec.proposal : null
        const baseVersion = failedProposal
          ? await loadBaseVersion(tx, project)
          : null
        const eligibility =
          failedProposal &&
          evaluateRepairEligibility(
            input.diagnostic,
            failedProposal,
            baseVersion?.files ?? null
          )
        const codeRelated = Boolean(
          eligibility?.codeRelated && input.codeRelated !== false
        )
        const withinScope = Boolean(
          eligibility?.withinScope && input.withinScope !== false
        )

        const runState: RunState = {
          requestId: assistantMsg.requestId,
          baseVersionId: exec.baseVersionId,
          attempt: exec.attempt,
          candidateId: exec.candidateId,
          status: assistantMsg.status,
          origin: exec.origin,
          budgetAvailable,
        }

        const decision = repairDecision(
          runState,
          input.incoming,
          codeRelated,
          withinScope
        )

        if (decision === "ignore") {
          return { action: "ignore" as const }
        }

        if (
          decision === "stop" ||
          !failedProposal ||
          !eligibility?.diagnostic
        ) {
          const stopReason =
            exec.origin !== "generate"
              ? "RESTORE_NOT_REPAIRABLE"
              : exec.attempt >= 1
                ? "REPAIR_LIMIT_REACHED"
                : !budgetAvailable
                  ? "REPAIR_BUDGET_EXHAUSTED"
                  : !codeRelated
                    ? "NON_CODE_ERROR"
                    : !withinScope
                      ? "OUT_OF_SCOPE_ERROR"
                      : "REPAIR_STOPPED"

          await tx.updateMessage({
            id: assistantMsg.id,
            status: "failed",
            parts: failedParts(assistantMsg.parts, stopReason),
          })

          return { action: "stop" as const, stopReason }
        }

        requireVisitorAvailable(busy)
        input.ensureModel?.()
        const user = exec.originalPrompt
          ? null
          : await tx.findUserMessage?.(project.id, assistantMsg.requestId)
        const originalPrompt =
          exec.originalPrompt ??
          user?.parts.publicParts.find((part) => part.type === "text")?.text
        const expiresAt = new Date(
          Math.min(deadline, start + (input.ttlMs ?? ATTEMPT_TTL_MS))
        ).toISOString()

        const nextExec: ServerExecutionRecord = {
          ...exec,
          attempt: 1,
          candidateId: null,
          failedProposal,
          proposal: null,
          diagnostic: eligibility.diagnostic,
          originalPrompt,
          modelCallCount,
          maxModelCalls,
          requestDeadlineAt: new Date(deadline).toISOString(),
          expiresAt,
        }

        await tx.updateMessage({
          id: assistantMsg.id,
          status: "repairing",
          parts: {
            publicParts: updateStatusPublicPart(
              [
                ...assistantMsg.parts.publicParts,
                {
                  type: "data-repair",
                  data: {
                    attempt: 1,
                    state: "repairing",
                    message: REPAIR_STARTED,
                  },
                },
              ],
              { status: "repairing" }
            ),
            execution: nextExec,
          },
        })

        return {
          action: "repair" as const,
          requestId: assistantMsg.requestId,
          baseVersionId: exec.baseVersionId,
          attempt: 1 as const,
          baseVersion,
          failedProposal,
          diagnostic:
            input.codeRelated === undefined
              ? eligibility.diagnostic
              : sanitizeDiagnostic(input.diagnostic),
          expiresAt,
          execution: nextExec,
        }
      })
    },

    async cancelRequest(
      input: CancelRequestInput
    ): Promise<CancelRequestResult> {
      assertUuidParam(input.visitorId, "INVALID_VISITOR_ID", "visitorId")
      assertUuidParam(input.projectId, "INVALID_PROJECT_ID", "projectId")
      assertUuidParam(input.requestId, "INVALID_REQUEST_ID", "requestId")

      return deps.repo.withTransaction(async (tx) => {
        const project = await tx.findProjectForVisitor(
          input.projectId,
          input.visitorId
        )
        if (!project) {
          throw new VersionsServiceError(
            404,
            "PROJECT_NOT_FOUND",
            "Project not found"
          )
        }

        const assistantMsg = await tx.lockAssistantMessage(
          input.projectId,
          input.requestId
        )
        if (!assistantMsg) {
          throw new VersionsServiceError(
            404,
            "REQUEST_NOT_FOUND",
            "Request not found"
          )
        }

        if (assistantMsg.status === "saved") {
          return {
            status: "saved" as const,
            versionId: assistantMsg.versionId,
          }
        }

        if (
          assistantMsg.status === "generating" ||
          assistantMsg.status === "repairing" ||
          assistantMsg.status === "pending"
        ) {
          const exec = assistantMsg.parts.execution
          const prunedExec = exec
            ? pruneExecutionOnTerminal({
                ...exec,
                stopReason: "CANCELLED_BY_USER",
              })
            : undefined

          await tx.updateMessage({
            id: assistantMsg.id,
            status: "cancelled",
            parts: {
              publicParts: updateStatusPublicPart(
                assistantMsg.parts.publicParts,
                { status: "cancelled", reason: "CANCELLED_BY_USER" }
              ),
              ...(prunedExec ? { execution: prunedExec } : {}),
            },
          })

          return {
            status: "cancelled" as const,
            versionId: null,
          }
        }

        return {
          status: assistantMsg.status,
          versionId: assistantMsg.versionId,
        }
      })
    },
  }
}

export type VersionsService = ReturnType<typeof createVersionsService>

export function getDefaultService(): VersionsService {
  const db = getDb()
  return createVersionsService({ repo: createDrizzleRepository(db) })
}

export async function createProject(
  input: CreateProjectInput
): Promise<ProjectSummary> {
  return getDefaultService().createProject(input)
}

export async function listProjects(
  input: ListProjectsInput
): Promise<ListProjectsResult> {
  return getDefaultService().listProjects(input)
}

export async function getProjectDetail(
  input: GetProjectDetailInput
): Promise<ProjectDetailResult | null> {
  return getDefaultService().getProjectDetail(input)
}

export async function createRestoreProposal(
  input: CreateRestoreProposalInput
): Promise<RestoreProposalResponse> {
  return getDefaultService().createRestoreProposal(input)
}

export async function confirmCandidate(
  input: ConfirmCandidateInput,
  repo = createDrizzleRepository(getDb())
): Promise<ConfirmCandidateResult> {
  const result = await createVersionsService({ repo }).confirmCandidate(input)
  if (result.status !== "saved" || !("idempotent" in result)) return result
  // Versions are immutable. Hydrate a replay after releasing the assistant lock,
  // using the confirmed ID even if the project has since advanced.
  const version = await repo.findVersionInProject(
    input.projectId,
    result.versionId
  )
  if (!version)
    throw new VersionsServiceError(
      404,
      "VERSION_NOT_FOUND",
      "Version not found in project"
    )
  return { ...result, files: version.files }
}

export async function claimRepairSlot(
  input: ClaimRepairSlotInput
): Promise<ClaimRepairSlotResult> {
  return getDefaultService().claimRepairSlot(input)
}

export async function cancelRequest(
  input: CancelRequestInput
): Promise<CancelRequestResult> {
  return getDefaultService().cancelRequest(input)
}

export async function readJsonBody(
  request: Request,
  maxBytes: number
): Promise<unknown> {
  const tooLarge = new VersionsServiceError(
    400,
    "REQUEST_TOO_LARGE",
    "请求体超过大小限制。"
  )
  if (Number(request.headers.get("content-length")) > maxBytes) throw tooLarge
  const reader = request.body?.getReader()
  if (!reader)
    throw new VersionsServiceError(400, "INVALID_JSON", "请求体不能为空。")
  const decoder = new TextDecoder("utf-8", { fatal: true })
  let bytes = 0
  let text = ""
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > maxBytes) {
        await reader.cancel()
        throw tooLarge
      }
      text += decoder.decode(value, { stream: true })
    }
    return JSON.parse(text + decoder.decode())
  } catch (error) {
    if (error instanceof VersionsServiceError) throw error
    throw new VersionsServiceError(
      400,
      "INVALID_JSON",
      "Request body must be valid JSON"
    )
  } finally {
    reader.releaseLock()
  }
}

export function jsonResponse(
  body: unknown,
  init?: {
    status?: number
    setCookieHeader?: string
    headers?: Record<string, string>
  }
): Response {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...init?.headers,
  })
  if (init?.setCookieHeader) {
    headers.set("Set-Cookie", init.setCookieHeader)
  }
  return new Response(JSON.stringify(body), {
    status: init?.status ?? 200,
    headers,
  })
}

export function errorResponse(
  status: number,
  code: string,
  message: string,
  init?: {
    setCookieHeader?: string
    extra?: Record<string, unknown>
  }
): Response {
  return jsonResponse(
    {
      ...init?.extra,
      error: { code, message },
    },
    { status, setCookieHeader: init?.setCookieHeader }
  )
}

function isDatabaseConnectivityError(error: unknown): boolean {
  if (error instanceof DatabaseNotConfiguredError) {
    return true
  }
  if (!error || typeof error !== "object") {
    return false
  }
  const errObj = error as { code?: unknown; cause?: unknown }
  if (typeof errObj.code === "string") {
    if (
      errObj.code === "ECONNREFUSED" ||
      errObj.code === "ETIMEDOUT" ||
      errObj.code === "ENOTFOUND" ||
      errObj.code === "EAI_AGAIN" ||
      errObj.code.startsWith("08") ||
      errObj.code.startsWith("53") ||
      errObj.code.startsWith("57")
    ) {
      return true
    }
  }
  if (errObj.cause && errObj.cause !== error) {
    return isDatabaseConnectivityError(errObj.cause)
  }
  return false
}

export function mapErrorToResponse(
  error: unknown,
  init?: { setCookieHeader?: string }
): Response {
  if (error instanceof VersionsServiceError) {
    return errorResponse(error.statusCode, error.code, error.message, init)
  }
  if (error instanceof PatchError)
    return errorResponse(error.status, error.code, error.message, init)
  if (error instanceof ModelUnavailableError)
    return errorResponse(503, error.code, error.message, init)
  if (uniqueViolation(error))
    return errorResponse(409, "REQUEST_CONFLICT", "请求已存在。", init)
  if (error instanceof ProposalValidationError) {
    return errorResponse(422, error.code, error.message, init)
  }
  if (isDatabaseConnectivityError(error)) {
    return errorResponse(
      503,
      "DATABASE_UNAVAILABLE",
      "Database is temporarily unavailable",
      init
    )
  }
  return errorResponse(500, "INTERNAL_ERROR", "Internal server error", init)
}
