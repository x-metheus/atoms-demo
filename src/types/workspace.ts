import type {
  AppFiles,
  AuthUser,
  CandidateRef,
  ComponentMapping,
  Diagnostic,
  ElementMapping,
  PublicMessage,
  Selection,
  StagedProposal,
  VersionSummary,
} from "./index"

export type WorkspaceMode = "preview" | "select" | "code"

export type WorkspaceStageStatus =
  | "idle"
  | "generating"
  | "checking"
  | "repairing"
  | "saving"
  | "saved"
  | "error"

export type SelectedTargetDisplay = {
  selection: Selection
  label: string
  repeatedContext: boolean
}

export type PendingSaveCandidate = {
  ref: CandidateRef
  files: AppFiles
  summary: string
  errorMessage: string
}

export type ActiveCandidateRun = {
  ref: CandidateRef
  proposal: StagedProposal
  files: AppFiles
}

export type ChatPanelProps = {
  messages: PublicMessage[]
  projectTitle: string
  versions: VersionSummary[]
  activeVersionId: string | null
  mode: WorkspaceMode
  onOpenView: (mode: "preview" | "code") => void
  onRestoreVersion: (sourceVersionId: string) => void
  stageStatus: WorkspaceStageStatus
  isBusy: boolean
  activeRequestId: string | null
  modelConfigured: boolean
  readOnly: boolean
  onReadOnlyChange: (next: boolean) => void
  selectedTarget: SelectedTargetDisplay | null
  onClearSelection: () => void
  pendingSave: PendingSaveCandidate | null
  canRetryGenerate: boolean
  errorBanner: string | null
  onSend: (message: string) => void
  onCancel: () => void
  onRetrySave: () => void
  onRetryGenerate: () => void
}

export type PreviewPromotionHandle = {
  promoteCandidate: (
    ref: CandidateRef,
    confirmedVersionId: string,
    confirmedFiles: AppFiles
  ) => Promise<void>
  discardCandidate: (ref?: CandidateRef) => void
  reloadActiveVersion: (versionId: string, files: AppFiles) => Promise<void>
}

export type PreviewStageProps = {
  projectId: string
  mode: WorkspaceMode
  activeVersionId: string | null
  activeFiles: AppFiles | null
  candidate: ActiveCandidateRun | null
  selectedTarget: SelectedTargetDisplay | null
  includeComponents?: boolean
  promotionRef?: { current: PreviewPromotionHandle | null }
  onSelectTarget: (target: SelectedTargetDisplay | null) => void
  onIndexUpdated?: (indices: {
    versionId: string | null
    elementIndex: ElementMapping[]
    componentIndex: ComponentMapping[]
  }) => void
  onCandidateReady: (ref: CandidateRef, files: AppFiles) => void
  onCandidateCodeError: (ref: CandidateRef, diagnostic: Diagnostic) => void
  onCandidateInfraError: (ref: CandidateRef, message: string) => void
  onCandidateTimeout: (ref: CandidateRef, message: string) => void
  onActiveRuntimeError?: (message: string) => void
}

export type WorkspaceToolbarProps = {
  user: AuthUser
  projectId: string
  projectTitle: string
  versionLabel: string | null
  versions?: VersionSummary[]
  activeVersionId?: string | null
  onRestoreVersion?: (sourceVersionId: string) => void
  isBusy?: boolean
  mode: WorkspaceMode
  onModeChange: (mode: WorkspaceMode) => void
  stageStatus: WorkspaceStageStatus
  hasFiles: boolean
  canSelect: boolean
}

export type CodePaneProps = {
  files: AppFiles | null
  selectedTarget: SelectedTargetDisplay | null
  componentIndex?: ComponentMapping[]
  componentsEnabled?: boolean
  onSelectComponent?: (component: ComponentMapping) => void
}
