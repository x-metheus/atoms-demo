import type {
  AppFiles,
  BoundTarget,
  Diagnostic,
  ElementChange,
  ExecutionOrigin,
  Intent,
  MessageStatus,
  Selection,
  TargetKind,
} from "./protocol"

export type ProjectSummary = {
  id: string
  title: string
  currentVersionId: string | null
  createdAt: string
  updatedAt: string
}

export type VersionSummary = {
  id: string
  projectId: string
  parentId: string | null
  requestId: string
  summary: string
  createdAt: string
}

export type VersionSnapshot = VersionSummary & {
  files: AppFiles
}

export type StagedProposal =
  | {
      kind: "app"
      title?: string
      files: AppFiles
      summary: string
    }
  | {
      kind: "element"
      target: BoundTarget
      elementId: string
      scope: "single" | "all-matching"
      change: ElementChange
      replacementSource: string
      summary: string
    }
  | {
      kind: "component"
      target: BoundTarget
      componentId: string
      componentName: string
      replacementSource: string
      summary: string
    }

export type ServerExecutionRecord = {
  baseVersionId: string | null
  inputHash: string
  origin: ExecutionOrigin
  intent?: Intent
  plan?: string[]
  targetKind: TargetKind
  boundSelection?: Selection
  originalPrompt?: string
  attempt: 0 | 1
  candidateId: string | null
  proposal?: StagedProposal | null
  failedProposal?: StagedProposal | null
  diagnostic?: Diagnostic | null
  stopReason?: string
  toolNames: string[]
  modelCallCount?: number
  maxModelCalls?: number
  totalInputTokens?: number
  totalOutputTokens?: number
  durationMs?: number
  requestDeadlineAt?: string
  expiresAt?: string
}

export type PublicMessagePart =
  | { type: "text"; text: string }
  | { type: "data-plan"; data: { steps: string[]; intent: Intent } }
  | {
      type: "data-tool"
      data: {
        toolCallId: string
        toolName: string
        state: "running" | "done" | "error"
        summary?: string
      }
    }
  | {
      type: "data-repair"
      data: {
        attempt: 1
        state: "repairing" | "succeeded" | "failed"
        message: string
      }
    }
  | {
      type: "data-status"
      data: {
        status: MessageStatus
        versionId?: string | null
        reason?: string
        message?: string
      }
    }

export type StoredMessageParts = {
  publicParts: PublicMessagePart[]
  execution?: ServerExecutionRecord
}

export type PublicMessage = {
  id: string
  projectId: string
  requestId: string
  role: "user" | "assistant"
  parts: PublicMessagePart[]
  status: MessageStatus
  versionId: string | null
  createdAt: string
}

export type RequestExecutionStatus = {
  requestId: string
  status: MessageStatus
  origin?: ExecutionOrigin
  baseVersionId: string | null
  attempt: 0 | 1
  candidateId: string | null
  versionId: string | null
  proposal?: StagedProposal | null
  stopReason?: string
}

export type SeedId = "board"

export type SeedDefinition = {
  id: SeedId
  title: string
  summary: string
  prompt: string
  files: AppFiles
}
