import type { CandidateRef, Diagnostic } from "./protocol"

export type ElementMapping = {
  id: string
  sourceKey: string
  file: "App.jsx"
  tag: string
  start: number
  end: number
  componentName: string
  componentId?: string
  repeatedContext: boolean
}

export type ComponentMapping = {
  id: string
  sourceKey: string
  file: "App.jsx"
  name: string
  kind: "root" | "page" | "component"
  start: number
  end: number
}

export type InstrumentOptions = {
  includeComponents?: boolean
}

export type InstrumentResult = {
  code: string
  elementIndex: ElementMapping[]
  componentIndex: ComponentMapping[]
}

export type CompileRequest = {
  type: "compile"
  id: string
  source: string
  sourceKey: string
  previewId?: string
  candidateRef?: CandidateRef
  includeComponents?: boolean
}

export type CompileSuccessPayload = {
  js: string
  map: unknown | null
  instrumentedCode?: string
  elementIndex: ElementMapping[]
  componentIndex: ComponentMapping[]
  durationMs: number
  previewId?: string
  candidateRef?: CandidateRef
}

export type CompilerWorkerOutbound =
  | { type: "compiler:ready"; readyMs: number }
  | ({ type: "compiler:result"; id: string } & CompileSuccessPayload)
  | {
      type: "compiler:error"
      id: string
      kind: "code" | "infra"
      diagnostic?: Diagnostic
      message: string
      previewId?: string
      candidateRef?: CandidateRef
    }

export type PreviewLifecycle = "preparing" | "candidate" | "active" | "disposed"

export type PreviewRuntimeMode = "candidate" | "active" | "disposed"

export type AppStateSnapshot = Record<string, unknown>

export type InspectorRect = {
  top: number
  left: number
  width: number
  height: number
}

export type InspectorHit = {
  elementId: string
  tag: string
  text: string
  rect: InspectorRect
  matches: number
}

export type PreviewErrorPayload = {
  kind: "render" | "runtime" | "script" | "unhandledrejection"
  name: string
  message: string
  line?: number
  rawLine?: number
  column?: number
  componentStack?: string
}

export type HostToPreviewMessage =
  | {
      type: "mount"
      previewId: string
      js: string
      css: string
      snapshot: AppStateSnapshot
      mode: PreviewRuntimeMode
    }
  | {
      type: "state-sync"
      previewId: string
      snapshot: AppStateSnapshot
      revision: number
    }
  | {
      type: "set-mode"
      previewId: string
      mode: PreviewRuntimeMode
    }
  | {
      type: "set-inspector"
      previewId: string
      enabled: boolean
    }
  | {
      type: "clear-selection"
      previewId: string
    }
  | {
      type: "dispose"
      previewId: string
    }

export type PreviewToHostMessage =
  | {
      type: "port-ready"
      previewId: string
    }
  | {
      type: "preview-ready"
      previewId: string
      mountedAt: number
    }
  | {
      type: "preview-error"
      previewId: string
      error: PreviewErrorPayload
    }
  | {
      type: "state-set"
      previewId: string
      key: string
      value: unknown
      revision: number
    }
  | {
      type: "state-write-blocked"
      previewId: string
      key: string
      mode: PreviewRuntimeMode
    }
  | {
      type: "sync-ack"
      previewId: string
      revision: number
    }
  | {
      type: "inspector-select"
      previewId: string
      hit: InspectorHit
    }
  | {
      type: "inspector-clear"
      previewId: string
    }
