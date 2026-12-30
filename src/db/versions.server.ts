import { Buffer } from "node:buffer"
import { createHash, randomUUID } from "node:crypto"
import { and, asc, desc, eq, inArray, lt, or, sql } from "drizzle-orm"
import { parseSync } from "oxc-parser"
import { z } from "zod"
import type {
  AppFiles,
  CandidateRef,
  Diagnostic,
  MessageStatus,
  ProjectSummary,
  PublicMessage,
  PublicMessagePart,
  RequestExecutionStatus,
  RunState,
  SeedDefinition,
  ServerExecutionRecord,
  StagedProposal,
  StoredMessageParts,
  VersionSnapshot,
  VersionSummary,
} from "@/types"
import { PatchError } from "../editor/patch.ts"
import {
  validateFullAppFiles,
  verifyAndApplyComponentPatch,
  verifyAndApplyElementPatch,
} from "../editor/validation.ts"
import { isValidUuid } from "./auth.server.ts"
import type { Database } from "./client.server.ts"
import { DatabaseNotConfiguredError, getDb } from "./client.server.ts"
import { messages, projects, versions } from "./schema.ts"

const DEFAULT_UNTITLED_PROJECT_TITLE = "未命名项目"
const MAX_TITLE_LENGTH = 120
const DEFAULT_LIST_LIMIT = 20
const MAX_LIST_LIMIT = 50
const DEFAULT_REPAIR_TTL_MS = 120_000
const MAX_DIAGNOSTIC_MESSAGE_LENGTH = 2000

export const createProjectBodySchema = z
  .object({
    title: z.string().trim().min(1).max(MAX_TITLE_LENGTH).optional(),
    seedId: z.literal("board").optional(),
  })
  .strict()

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
  readonly statusCode: 400 | 404 | 409 | 422 | 503
  readonly code: string

  constructor(
    statusCode: 400 | 404 | 409 | 422 | 503,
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
      return {
        "App.jsx": patchedJsx,
        "styles.css": baseFiles["styles.css"],
      }
    }

    const { patchedJsx } = verifyAndApplyComponentPatch(
      baseFiles["App.jsx"],
      baseVersionId,
      proposal.target,
      proposal.componentName,
      proposal.replacementSource
    )
    return {
      "App.jsx": patchedJsx,
      "styles.css": baseFiles["styles.css"],
    }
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

export function sanitizeDiagnostic(diagnostic: Diagnostic): Diagnostic {
  const sanitizedMessage = String(diagnostic.message)
    .trim()
    .slice(0, MAX_DIAGNOSTIC_MESSAGE_LENGTH)

  const sanitized: Diagnostic = {
    phase: diagnostic.phase,
    code: diagnostic.code,
    file: "App.jsx",
    message: sanitizedMessage,
  }
  if (
    typeof diagnostic.line === "number" &&
    Number.isInteger(diagnostic.line) &&
    diagnostic.line >= 1
  ) {
    sanitized.line = diagnostic.line
  }
  if (
    typeof diagnostic.column === "number" &&
    Number.isInteger(diagnostic.column) &&
    diagnostic.column >= 0
  ) {
    sanitized.column = diagnostic.column
  }
  return sanitized
}

function updateStatusPublicPart(
  parts: PublicMessagePart[],
  statusData: {
    status: MessageStatus
    versionId?: string | null
    reason?: string
  }
): PublicMessagePart[] {
  const filtered = parts.filter((part) => part.type !== "data-status")
  const data: {
    status: MessageStatus
    versionId?: string | null
    reason?: string
  } = {
    status: statusData.status,
  }
  if (statusData.versionId !== undefined) {
    data.versionId = statusData.versionId
  }
  if (statusData.reason !== undefined) {
    data.reason = statusData.reason
  }
  return [...filtered, { type: "data-status", data }]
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
  insertProject: (input: {
    visitorId: string
    title: string
    currentVersionId: string | null
  }) => Promise<ProjectRecord>
  findProjectForVisitor: (
    projectId: string,
    visitorId: string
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
  withTransaction: <T>(fn: (tx: VersionsTx) => Promise<T>) => Promise<T>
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
    parts: StoredMessageParts
  }) => Promise<MessageRecord | null>
}

type DrizzleTxClient = Parameters<Parameters<Database["transaction"]>[0]>[0]

function wrapDrizzleTx(tx: DrizzleTxClient): VersionsTx {
  return {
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

    async findProjectForVisitor(projectId, visitorId) {
      const rows = await tx
        .select()
        .from(projects)
        .where(
          and(eq(projects.id, projectId), eq(projects.visitorId, visitorId))
        )
        .limit(1)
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
    async withTransaction(fn) {
      return db.transaction(async (tx) => fn(wrapDrizzleTx(tx)))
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
            inArray(messages.status, ["generating", "repairing"])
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

export type ConfirmCandidateInput = {
  visitorId: string
  projectId: string
  ref: CandidateRef
  outcome: "ready" | "failed"
}

export type ConfirmCandidateResult =
  | {
      status: "saved"
      versionId: string
      idempotent: true
    }
  | {
      status: "saved"
      versionId: string
      files: AppFiles
    }
  | {
      status: "failed"
    }
  | {
      status: "conflict"
      code: "STALE_OR_MISMATCHED_CANDIDATE" | "VERSION_CONFLICT"
    }

export type ClaimRepairSlotInput = {
  visitorId: string
  projectId: string
  incoming: CandidateRef
  codeRelated: boolean
  withinScope: boolean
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
      failedProposal: StagedProposal | null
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

async function loadDefaultSeed(seedId: string): Promise<SeedDefinition | null> {
  const { getSeed } = await import("@/fixtures/board")
  return getSeed(seedId)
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

export function createVersionsService(deps: VersionsServiceDeps) {
  const resolveSeed = deps.getSeed ?? loadDefaultSeed
  const materialize = deps.materializeProposal ?? materializeProposalFiles
  const now = deps.now ?? (() => new Date())
  const generateId = deps.generateId ?? (() => randomUUID())

  return {
    async createProject(input: CreateProjectInput): Promise<ProjectSummary> {
      assertUuidParam(input.visitorId, "INVALID_VISITOR_ID", "visitorId")
      const validatedTitle = validateOptionalTitle(input.title)

      if (input.seedId !== undefined) {
        const seed = await resolveSeed(input.seedId)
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

          if (
            isInflight &&
            exec &&
            !Number.isNaN(expiresAtMs) &&
            expiresAtMs <= now().getTime()
          ) {
            const prunedExec = pruneExecutionOnTerminal({
              ...exec,
              stopReason: "EXECUTION_TIMEOUT",
            })
            const nextParts: StoredMessageParts = {
              publicParts: updateStatusPublicPart(
                assistantRow.parts.publicParts,
                { status: "failed", reason: "EXECUTION_TIMEOUT" }
              ),
              execution: prunedExec,
            }
            const timedOutRow = await deps.repo.markInflightMessageTimedOut({
              id: assistantRow.id,
              parts: nextParts,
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

          const effectiveExec = assistantRow.parts.execution
          requestStatus = {
            requestId: assistantRow.requestId,
            status: assistantRow.status,
            baseVersionId: effectiveExec?.baseVersionId ?? null,
            attempt: effectiveExec?.attempt ?? 0,
            candidateId: effectiveExec?.candidateId ?? null,
            versionId: assistantRow.versionId,
            proposal:
              assistantRow.status === "pending"
                ? (effectiveExec?.proposal ?? null)
                : null,
            ...(effectiveExec?.stopReason
              ? { stopReason: effectiveExec.stopReason }
              : {}),
          }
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

    async confirmCandidate(
      input: ConfirmCandidateInput
    ): Promise<ConfirmCandidateResult> {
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
            exec !== undefined &&
            assistantMsg.requestId === input.ref.requestId &&
            exec.baseVersionId === input.ref.baseVersionId &&
            exec.attempt === input.ref.attempt &&
            exec.candidateId === input.ref.candidateId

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
            const prunedExec = pruneExecutionOnTerminal({
              ...exec,
              stopReason,
            })
            await tx.updateMessage({
              id: assistantMsg.id,
              status: "failed",
              parts: {
                publicParts: updateStatusPublicPart(
                  assistantMsg.parts.publicParts,
                  { status: "failed", reason: stopReason }
                ),
                execution: prunedExec,
              },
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
        if (error instanceof VersionConflictRollbackError) {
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

      const budgetAvailable = input.budgetAvailable ?? true
      const ttlMs = input.ttlMs ?? DEFAULT_REPAIR_TTL_MS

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
          input.incoming.requestId
        )
        if (!assistantMsg) {
          return { action: "ignore" as const }
        }

        if (project.currentVersionId !== input.incoming.baseVersionId) {
          return { action: "ignore" as const }
        }

        const exec = assistantMsg.parts.execution
        if (!exec || exec.candidateId === null) {
          return { action: "ignore" as const }
        }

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
          input.codeRelated,
          input.withinScope
        )

        if (decision === "ignore") {
          return { action: "ignore" as const }
        }

        if (decision === "stop") {
          const stopReason =
            exec.origin !== "generate"
              ? "RESTORE_NOT_REPAIRABLE"
              : exec.attempt >= 1
                ? "REPAIR_LIMIT_REACHED"
                : !budgetAvailable
                  ? "REPAIR_BUDGET_EXHAUSTED"
                  : !input.codeRelated
                    ? "NON_CODE_ERROR"
                    : !input.withinScope
                      ? "OUT_OF_SCOPE_ERROR"
                      : "REPAIR_STOPPED"

          const prunedExec = pruneExecutionOnTerminal({
            ...exec,
            stopReason,
          })

          await tx.updateMessage({
            id: assistantMsg.id,
            status: "failed",
            parts: {
              publicParts: updateStatusPublicPart(
                assistantMsg.parts.publicParts,
                { status: "failed", reason: stopReason }
              ),
              execution: prunedExec,
            },
          })

          return { action: "stop" as const, stopReason }
        }

        const sanitizedDiagnostic = sanitizeDiagnostic(input.diagnostic)
        const expiresAt = new Date(now().getTime() + ttlMs).toISOString()
        const failedProposal = exec.proposal ?? null

        const nextExec: ServerExecutionRecord = {
          ...exec,
          attempt: 1,
          candidateId: null,
          failedProposal,
          proposal: null,
          diagnostic: sanitizedDiagnostic,
          expiresAt,
        }

        await tx.updateMessage({
          id: assistantMsg.id,
          status: "repairing",
          parts: {
            publicParts: assistantMsg.parts.publicParts,
            execution: nextExec,
          },
        })

        return {
          action: "repair" as const,
          requestId: assistantMsg.requestId,
          baseVersionId: exec.baseVersionId,
          attempt: 1 as const,
          failedProposal,
          diagnostic: sanitizedDiagnostic,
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

function getDefaultService(): VersionsService {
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

export async function confirmCandidate(
  input: ConfirmCandidateInput
): Promise<ConfirmCandidateResult> {
  return getDefaultService().confirmCandidate(input)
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
