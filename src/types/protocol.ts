export type AppFiles = {
  "App.jsx": string
  "styles.css": string
}

export type SourceSelection = {
  sourceKey: string
  start: number
  end: number
  originalSource: string
}

export type ElementSelection = SourceSelection & {
  kind: "element"
  elementId: string
  scope: "single" | "all-matching"
}

export type ComponentSelection = SourceSelection & {
  kind: "component"
  componentId: string
  componentName: string
  scope: "all-matching"
}

export type Selection = ElementSelection | ComponentSelection

export type ElementStylePatch = {
  backgroundColor?: string
  color?: string
  borderRadius?: number
  fontSize?: number
}

export type ElementChange =
  | {
      type: "style"
      styles: ElementStylePatch
      prefixIcon?: "plus"
      text?: string
    }
  | {
      type: "text"
      text: string
    }
  | {
      type: "replace"
      replacementJsx: string
    }

export type EditElementInput = {
  change: ElementChange
  summary: string
}

export type BoundTarget = {
  baseVersionId: string
  start: number
  end: number
  originalSource: string
}

export type CandidateRef = {
  requestId: string
  baseVersionId: string | null
  attempt: 0 | 1
  candidateId: string
}

export type Diagnostic = {
  phase: "compile" | "mount"
  code: "JSX_PARSE" | "JSX_TRANSFORM" | "RENDER_ERROR"
  file: "App.jsx"
  line?: number
  column?: number
  message: string
}

export type ChatRequest = {
  projectId: string
  requestId: string
  baseVersionId: string | null
  message: string
  readOnly?: boolean
  selection?: Selection
}

export type RepairRequest = CandidateRef & {
  projectId: string
  attempt: 0
  diagnostic: Diagnostic
}

export type CancelRequest = {
  projectId: string
  requestId: string
}

export type VersionConfirmRequest = CandidateRef & {
  outcome: "ready" | "failed"
}

export type RestoreRequest = {
  requestId: string
  baseVersionId: string | null
  sourceVersionId: string
}

export type TargetKind = "app" | "element" | "component"

export type Intent = "answer" | "clarify" | "create" | "update"

export type Decision =
  | { intent: "answer" }
  | { intent: "clarify"; question: string }
  | { intent: "create" | "update"; steps: string[] }

export type MessageStatus =
  | "generating"
  | "pending"
  | "repairing"
  | "saved"
  | "answered"
  | "failed"
  | "cancelled"

export type ExecutionOrigin = "generate" | "restore"

export type RunState = CandidateRef & {
  status: MessageStatus
  origin: ExecutionOrigin
  budgetAvailable: boolean
}
