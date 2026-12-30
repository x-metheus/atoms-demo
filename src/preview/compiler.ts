import type {
  CandidateRef,
  CompileRequest,
  CompilerWorkerOutbound,
  CompileSuccessPayload,
  Diagnostic,
} from "@/types"

export interface CompilerReadyInfo {
  readyMs: number
}

export interface CompileSourceRequest {
  source: string
  sourceKey: string
  id?: string
  previewId?: string
  candidateRef?: CandidateRef
  includeComponents?: boolean
}

export class CompilerError extends Error {
  readonly kind: "code" | "infra"
  readonly diagnostic?: Diagnostic
  readonly previewId?: string
  readonly candidateRef?: CandidateRef

  constructor(options: {
    kind: "code" | "infra"
    message: string
    diagnostic?: Diagnostic
    previewId?: string
    candidateRef?: CandidateRef
  }) {
    super(options.message)
    this.name = "CompilerError"
    this.kind = options.kind
    this.diagnostic = options.diagnostic
    this.previewId = options.previewId
    this.candidateRef = options.candidateRef
  }
}

export interface CompilerWorkerLike {
  onmessage: ((event: MessageEvent<CompilerWorkerOutbound>) => void) | null
  onerror: ((event: ErrorEvent) => void) | null
  onmessageerror: (() => void) | null
  postMessage: (message: CompileRequest) => void
  terminate: () => void
}

export interface PreviewCompilerClient {
  warmup: () => Promise<CompilerReadyInfo | null>
  compileSource: (req: CompileSourceRequest) => Promise<CompileSuccessPayload>
  dispose: () => void
}

export interface CreatePreviewCompilerOptions {
  workerFactory?: () => CompilerWorkerLike
}

interface PendingCompile {
  resolve: (result: CompileSuccessPayload) => void
  reject: (error: CompilerError) => void
  previewId?: string
  candidateRef?: CandidateRef
}

interface WorkerSession {
  worker: CompilerWorkerLike
  readyPromise: Promise<CompilerReadyInfo>
  isReady: boolean
  readySettled: boolean
  closed: boolean
  pending: Map<string, PendingCompile>
  resolveReady: (info: CompilerReadyInfo) => void
  rejectReady: (error: CompilerError) => void
}

function isBrowserWorkerEnvironment(): boolean {
  return typeof window !== "undefined" && typeof Worker !== "undefined"
}

function createDefaultWorker(): CompilerWorkerLike {
  return new Worker(new URL("./compiler.worker.ts", import.meta.url), {
    type: "module",
  }) as unknown as CompilerWorkerLike
}

export function createPreviewCompiler(
  options: CreatePreviewCompilerOptions = {}
): PreviewCompilerClient {
  let activeSession: WorkerSession | null = null
  let consecutiveCrashes = 0
  let requestSeq = 0

  function teardownSession(
    session: WorkerSession,
    reason: CompilerError
  ): void {
    if (session.closed) {
      return
    }
    session.closed = true
    session.worker.onmessage = null
    session.worker.onerror = null
    session.worker.onmessageerror = null

    try {
      session.worker.terminate()
    } catch {
      // Ignore worker termination errors.
    }

    if (activeSession === session) {
      activeSession = null
    }

    if (!session.readySettled) {
      session.readySettled = true
      session.rejectReady(reason)
    }

    for (const entry of session.pending.values()) {
      entry.reject(
        new CompilerError({
          kind: "infra",
          message: reason.message,
          previewId: entry.previewId,
          candidateRef: entry.candidateRef,
        })
      )
    }
    session.pending.clear()
  }

  function handleWorkerCrash(session: WorkerSession, message: string): void {
    if (session.closed) {
      return
    }
    const infraError = new CompilerError({
      kind: "infra",
      message,
    })
    teardownSession(session, infraError)

    // Automatically recreate once after an unexpected infrastructure crash,
    // without looping if the replacement worker also crashes before ready.
    if (consecutiveCrashes < 1) {
      consecutiveCrashes += 1
      try {
        const replacement = spawnSession()
        // Prevent unhandled rejection if the background replacement also fails.
        void replacement.readyPromise.catch(() => {})
      } catch {
        // Leave activeSession null so a subsequent explicit call can retry.
      }
    }
  }

  function spawnSession(): WorkerSession {
    const worker = options.workerFactory
      ? options.workerFactory()
      : createDefaultWorker()

    let resolveReady!: (info: CompilerReadyInfo) => void
    let rejectReady!: (error: CompilerError) => void
    const readyPromise = new Promise<CompilerReadyInfo>((resolve, reject) => {
      resolveReady = resolve
      rejectReady = reject
    })

    const session: WorkerSession = {
      worker,
      readyPromise,
      isReady: false,
      readySettled: false,
      closed: false,
      pending: new Map(),
      resolveReady,
      rejectReady,
    }

    worker.onmessage = (event: MessageEvent<CompilerWorkerOutbound>) => {
      if (session.closed) {
        return
      }
      const msg = event.data

      if (msg.type === "compiler:ready") {
        consecutiveCrashes = 0
        if (!session.readySettled) {
          session.readySettled = true
          session.isReady = true
          session.resolveReady({ readyMs: msg.readyMs })
        }
        return
      }

      if (msg.type === "compiler:result") {
        const entry = session.pending.get(msg.id)
        if (entry) {
          session.pending.delete(msg.id)
          entry.resolve({
            js: msg.js,
            map: msg.map,
            instrumentedCode: msg.instrumentedCode,
            elementIndex: msg.elementIndex,
            componentIndex: msg.componentIndex,
            durationMs: msg.durationMs,
            previewId: msg.previewId,
            candidateRef: msg.candidateRef,
          })
        }
        return
      }

      const entry = session.pending.get(msg.id)
      if (entry) {
        session.pending.delete(msg.id)
        entry.reject(
          new CompilerError({
            kind: msg.kind,
            message: msg.message,
            diagnostic: msg.diagnostic,
            previewId: msg.previewId ?? entry.previewId,
            candidateRef: msg.candidateRef ?? entry.candidateRef,
          })
        )
      }
    }

    worker.onerror = (event: ErrorEvent) => {
      const detail = event.message || "Preview compiler worker crashed"
      handleWorkerCrash(session, detail)
    }

    worker.onmessageerror = () => {
      handleWorkerCrash(
        session,
        "Preview compiler worker message deserialization failed"
      )
    }

    activeSession = session
    return session
  }

  function ensureSession(): WorkerSession | null {
    if (!options.workerFactory && !isBrowserWorkerEnvironment()) {
      return null
    }
    if (activeSession && !activeSession.closed) {
      return activeSession
    }
    return spawnSession()
  }

  async function warmup(): Promise<CompilerReadyInfo | null> {
    const session = ensureSession()
    if (!session) {
      return null
    }
    return session.readyPromise
  }

  async function runCompile(
    req: CompileSourceRequest
  ): Promise<CompileSuccessPayload> {
    const session = ensureSession()
    if (!session) {
      throw new CompilerError({
        kind: "infra",
        message: "Preview compiler requires a browser Web Worker environment",
        previewId: req.previewId,
        candidateRef: req.candidateRef,
      })
    }

    if (!session.isReady) {
      await session.readyPromise
    }

    if (session.closed) {
      throw new CompilerError({
        kind: "infra",
        message: "Preview compiler worker was closed before dispatch",
        previewId: req.previewId,
        candidateRef: req.candidateRef,
      })
    }

    requestSeq += 1
    const id = req.id ?? `compile-${requestSeq}`

    return new Promise<CompileSuccessPayload>((resolve, reject) => {
      session.pending.set(id, {
        resolve,
        reject,
        previewId: req.previewId,
        candidateRef: req.candidateRef,
      })

      const message: CompileRequest = {
        type: "compile",
        id,
        source: req.source,
        sourceKey: req.sourceKey,
        previewId: req.previewId,
        candidateRef: req.candidateRef,
        includeComponents: req.includeComponents,
      }

      try {
        session.worker.postMessage(message)
      } catch (err) {
        session.pending.delete(id)
        reject(
          new CompilerError({
            kind: "infra",
            message: err instanceof Error ? err.message : String(err),
            previewId: req.previewId,
            candidateRef: req.candidateRef,
          })
        )
      }
    })
  }

  function dispose(): void {
    consecutiveCrashes = 0
    if (!activeSession) {
      return
    }
    teardownSession(
      activeSession,
      new CompilerError({
        kind: "infra",
        message: "Preview compiler disposed",
      })
    )
  }

  return {
    warmup,
    compileSource: runCompile,
    dispose,
  }
}

const defaultCompiler = createPreviewCompiler()

export function warmupCompiler(): Promise<CompilerReadyInfo | null> {
  return defaultCompiler.warmup()
}

export function compileSource(
  req: CompileSourceRequest
): Promise<CompileSuccessPayload> {
  return defaultCompiler.compileSource(req)
}

export function disposeCompiler(): void {
  defaultCompiler.dispose()
}
