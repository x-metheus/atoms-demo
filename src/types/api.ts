import type {
  AppFiles,
  CandidateRef,
  Intent,
  MessageStatus,
  ProjectSummary,
  PublicMessage,
  RequestExecutionStatus,
  StagedProposal,
  VersionSnapshot,
  VersionSummary,
} from "./index"

export type AuthUser = {
  id: string
  email: string
  name: string
}

export type ApiErrorBody = {
  error: {
    code: string
    message: string
  }
  status?: "conflict"
}

export type CreateProjectResponse = {
  project: ProjectSummary
}

export type ListProjectsResponse = {
  projects: ProjectSummary[]
  nextCursor: string | null
}

export type ProjectDetailResponse = {
  project: ProjectSummary
  version: VersionSnapshot | null
  versions: VersionSummary[]
  messages: PublicMessage[]
  requestStatus?: RequestExecutionStatus | null
}

export type ConfirmVersionResponse =
  | {
      status: "saved"
      versionId: string
      files: AppFiles
      title?: string
      idempotent?: true
    }
  | {
      status: "failed"
    }
  | {
      status: "conflict"
      error: {
        code: "STALE_OR_MISMATCHED_CANDIDATE" | "VERSION_CONFLICT"
        message: string
      }
    }

export type CancelRequestResponse = {
  status: MessageStatus
  versionId: string | null
}

export type ProposalStreamData = {
  ref: CandidateRef
  proposal: StagedProposal
}

export type ChatStreamMeta = {
  projectId: string
  requestId: string
  attempt: 0 | 1
}

export type ChatStreamEvent =
  | (ChatStreamMeta & { type: "text-start"; id?: string })
  | (ChatStreamMeta & { type: "text-delta"; delta: string; id?: string })
  | (ChatStreamMeta & { type: "text-end"; id?: string })
  | (ChatStreamMeta & {
      type: "data-plan"
      data: { steps: string[]; intent: Intent }
    })
  | (ChatStreamMeta & {
      type: "data-tool"
      data: {
        toolCallId: string
        toolName: string
        state: "running" | "done" | "error"
        summary?: string
      }
    })
  | (ChatStreamMeta & {
      type: "data-proposal"
      data: ProposalStreamData
    })
  | (ChatStreamMeta & {
      type: "data-repair"
      data: {
        attempt: 1
        state: "repairing" | "succeeded" | "failed"
        message: string
      }
    })
  | (ChatStreamMeta & {
      type: "data-status"
      data: {
        status: MessageStatus
        versionId?: string | null
        reason?: string
        message?: string
      }
    })
  | (ChatStreamMeta & {
      type: "error"
      errorText: string
    })
  | (ChatStreamMeta & {
      type: "abort"
      reason?: string
    })
  | (ChatStreamMeta & {
      type: "finish"
      finishReason?: string
    })

export type ChatJsonFallbackResponse =
  | {
      kind: "replay"
      requestStatus: RequestExecutionStatus
      assistantMessage?: PublicMessage | null
    }
  | {
      kind: "repair-ignored"
      status: MessageStatus
      versionId: string | null
    }
  | {
      kind: "repair-stopped"
      status: "failed"
      stopReason: string
      message: string
    }

export type RestoreProposalResponse = {
  ref: CandidateRef
  proposal: StagedProposal
  sourceVersionId: string
  assistantMessage: PublicMessage
}

export type VersionDiffSummary = {
  currentVersionId: string
  parentVersionId: string | null
  hasParent: boolean
  jsxChanged: boolean
  cssChanged: boolean
  addedComponents: string[]
  removedComponents: string[]
  modifiedComponents: string[]
  summaryText: string
}
