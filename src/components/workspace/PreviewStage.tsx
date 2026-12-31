import { cn } from "cn"
import { AlertCircleIcon, AppWindowIcon, RefreshCwIcon } from "lucide-react"
import { createRef, type RefObject, useEffect, useRef, useState } from "react"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { Spinner } from "@/components/ui/spinner"
import {
  buildElementSelection,
  formatSelectionLabel,
  isSelectionStale,
  requiresAllMatchingConfirmation,
} from "@/editor/selection"
import {
  createPreviewBridge,
  createPreviewSrcDoc,
  type PreviewBridge,
} from "@/preview/bridge"
import {
  CompilerError,
  type CompilerWorkerLike,
  createPreviewCompiler,
} from "@/preview/compiler"
import { mapCompiledLocationToOriginal } from "@/preview/sourcemap"
import {
  createAppStateStorage,
  STORAGE_UNSAVED_WARNING,
} from "@/preview/storage"
import type {
  AppFiles,
  CandidateRef,
  CompileSuccessPayload,
  Diagnostic,
  InspectorHit,
  PreviewErrorPayload,
  PreviewPromotionHandle,
  PreviewStageProps,
  SelectedTargetDisplay,
} from "@/types"
import { TemplateConfirmDialog } from "./TemplateConfirmDialog"

const TIMEOUT_MS = 8000
const WARMUP_TIMEOUT_MS = 20000

interface Frame {
  id: string
  iframe: RefObject<HTMLIFrameElement | null>
  srcDoc: string
  bridge: PreviewBridge
  compiled: CompileSuccessPayload
  ready: boolean
  dispose: () => void
}

interface Run {
  sourceKey: string
  files: AppFiles
  ref?: CandidateRef
  frame?: Frame
  promotingTo?: string
}

interface StageView {
  active?: Frame
  candidate?: Frame
  loading: boolean
  error: string | null
  unsaved: boolean
  externalChange: boolean
  confirmation: SelectedTargetDisplay | null
}

function sameCandidate(a?: CandidateRef, b?: CandidateRef) {
  return (
    a?.candidateId === b?.candidateId &&
    a?.requestId === b?.requestId &&
    a?.baseVersionId === b?.baseVersionId &&
    a?.attempt === b?.attempt
  )
}

function mountErrorMessage(error: PreviewErrorPayload, source: string) {
  if (error.name === "ReferenceError") {
    const identifier =
      /^([A-Za-z_$][\w$]*)\s+is not defined\b/.exec(error.message)?.[1] ??
      /^Can't find variable:\s*([A-Za-z_$][\w$]*)\b/.exec(error.message)?.[1]
    const message = "ReferenceError · 未定义的标识符"
    // JavaScript identifiers can contain $, Unicode letters and joiners. A
    // word-boundary check alone could verify a substring of a longer name.
    return identifier &&
      source
        .match(/[$\p{ID_Continue}\p{Join_Control}]+/gu)
        ?.includes(identifier)
      ? `${message} ${identifier}`
      : message
  }
  return [
    "TypeError",
    "RangeError",
    "SyntaxError",
    "URIError",
    "SecurityError",
  ].includes(error.name)
    ? `${error.name} · 组件首次渲染失败`
    : "组件首次渲染失败"
}

function mountDiagnostic(
  error: PreviewErrorPayload,
  compiled: CompileSuccessPayload,
  files: AppFiles
): Diagnostic {
  const position = mapCompiledLocationToOriginal(
    compiled.map,
    error.line,
    error.column,
    compiled.instrumentedCode,
    files["App.jsx"]
  )
  return {
    phase: "mount",
    code: "RENDER_ERROR",
    file: "App.jsx",
    ...position,
    message: mountErrorMessage(error, files["App.jsx"]),
  }
}

function withTimeout<T>(
  operation: Promise<T>,
  timeoutMs = TIMEOUT_MS
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("预览编译超时")), timeoutMs)
    operation.then(resolve, reject).finally(() => clearTimeout(timer))
  })
}

function startCompiler() {
  // The compiler normally spawns a replacement immediately on a crash. The
  // stage owns the single retry across warmup, compilation and frame boot.
  let spawned = false
  const client = createPreviewCompiler({
    workerFactory: () => {
      if (spawned) throw new Error("预览编译器已停止")
      spawned = true
      return new Worker(
        new URL("../../preview/compiler.worker.ts", import.meta.url),
        {
          type: "module",
        }
      ) as unknown as CompilerWorkerLike
    },
  })
  const ready = client.warmup()
  // The first run consumes the warmup result, including early failures.
  void ready.catch(() => {})
  return { client, ready }
}

class MountTimeout extends Error {}

/** One project owns its worker, storage namespace and both frame lifetimes. */
export function createPreviewSession(
  projectId: string,
  visitorScope: string,
  setView: (view: StageView) => void
) {
  const storage = createAppStateStorage({ projectId, visitorScope })
  let compiler = startCompiler()
  let props: PreviewStageProps
  let active: Run | null = null
  let candidate: Run | null = null
  let confirmation: SelectedTargetDisplay | null = null
  let error: string | null = null
  let externalChange = false
  let unsaved = Boolean(storage.getWarning())
  let disposed = false
  let serial = 0

  function publish() {
    if (disposed) return
    setView({
      active: active?.frame,
      candidate: candidate?.frame,
      loading: Boolean(active && !active.frame?.ready && !error),
      error,
      unsaved,
      externalChange,
      confirmation,
    })
  }

  function clearSelection() {
    confirmation = null
    active?.frame?.bridge.clearSelection()
    props.onSelectTarget(null)
    publish()
  }

  function select(run: Run, hit: InspectorHit) {
    if (active !== run || candidate?.promotingTo || props.mode !== "select")
      return
    const mapping = run.frame?.compiled.elementIndex.find(
      (element) => element.id === hit.elementId
    )
    if (
      !mapping ||
      mapping.sourceKey !== run.sourceKey ||
      mapping.tag.toLowerCase() !== hit.tag
    )
      return
    const repeated = requiresAllMatchingConfirmation(mapping, hit.matches)
    const target = {
      selection: buildElementSelection(
        mapping,
        run.files["App.jsx"],
        repeated ? "all-matching" : "single"
      ),
      label: formatSelectionLabel(mapping, hit.text),
      repeatedContext: repeated,
    }
    if (repeated) {
      confirmation = target
      publish()
    } else {
      props.onSelectTarget(target)
    }
  }

  function confirmTemplate() {
    if (!confirmation || confirmation.selection.sourceKey !== active?.sourceKey)
      return
    props.onSelectTarget(confirmation)
    confirmation = null
    publish()
  }

  function handleEscape(event: KeyboardEvent) {
    if (event.key === "Escape" && (confirmation || props.selectedTarget))
      clearSelection()
  }
  window.addEventListener("keydown", handleEscape)
  const detach = storage.attachCrossTabListener(window, {
    deferExternalReload: true,
    onExternalChange: () => {
      externalChange = true
      publish()
    },
  })
  const unsubscribe = storage.subscribe((change) => {
    const wasUnsaved = unsaved
    unsaved = Boolean(change.warning)
    if (
      (change.changedKey === "route" || change.changedKey === null) &&
      (props.selectedTarget || confirmation)
    ) {
      clearSelection()
    } else if (unsaved !== wasUnsaved || change.source === "cross-tab") {
      publish()
    }
  })

  async function reloadStorage() {
    externalChange = false
    storage.reloadFromStorage()
    const bridge = active?.frame?.bridge
    if (bridge?.getLifecycle() === "active" && !candidate?.promotingTo) {
      try {
        await bridge.syncState()
      } catch {
        if (bridge !== active?.frame?.bridge) return
        externalChange = true
        publish()
      }
    }
  }

  function reportActiveError(message: string) {
    error = message
    publish()
    props.onActiveRuntimeError?.(message)
  }

  function mount(run: Run, id: string, compiled: CompileSuccessPayload) {
    const iframe = createRef<HTMLIFrameElement>()
    const { srcDoc } = createPreviewSrcDoc(id)
    return new Promise<void>((resolve, reject) => {
      const bridge = createPreviewBridge({
        previewId: id,
        iframe: () => iframe.current,
        storage,
        autoSyncCrossTab: false,
        onReady: () => {
          if (frame.ready) return
          frame.ready = true
          clearTimeout(timer)
          resolve()
        },
        onError: (failure) => {
          if (frame.ready) {
            if (active === run) {
              reportActiveError(
                "当前版本运行出错，请重新加载预览或在对话中提出修改。"
              )
            } else {
              // Ready was already reported. A saved version must be reloaded
              // if the pending frame fails before the host can promote it.
              frame.dispose()
            }
          } else if (
            candidate === run &&
            (failure.kind === "render" ||
              failure.kind === "runtime" ||
              failure.kind === "unhandledrejection" ||
              (failure.kind === "script" && failure.name !== "ScriptLoadError"))
          ) {
            const diagnostic = mountDiagnostic(failure, compiled, run.files)
            reject(
              new CompilerError({
                kind: "code",
                diagnostic,
                message: diagnostic.message,
              })
            )
          } else {
            reject(new Error("预览脚本加载或运行失败"))
          }
        },
        onInspectorSelect: (hit) => select(run, hit),
        onInspectorClear: () => {
          if (active === run) clearSelection()
        },
        onWriteRejected: () => {
          if (active !== run || candidate?.promotingTo) return
          unsaved = true
          publish()
        },
      })
      const timer = setTimeout(() => {
        reject(
          bridge.getSession().portReady
            ? new MountTimeout("预览挂载超时")
            : new Error("预览连接超时")
        )
      }, TIMEOUT_MS)
      const frame: Frame = {
        id,
        iframe,
        srcDoc,
        bridge,
        compiled,
        ready: false,
        dispose: () => {
          clearTimeout(timer)
          bridge.dispose()
          reject(new Error("预览已关闭"))
        },
      }
      run.frame = frame
      bridge.setInspectorEnabled(active === run && props.mode === "select")
      bridge.mount({
        js: compiled.js,
        css: run.files["styles.css"],
        mode: active === run ? "active" : "candidate",
      })
      publish()
    })
  }

  function publishIndex() {
    const compiled = active?.frame?.compiled
    props.onIndexUpdated?.({
      versionId: active?.sourceKey ?? null,
      elementIndex: compiled?.elementIndex ?? [],
      componentIndex: compiled?.componentIndex ?? [],
    })
  }

  async function prepare(run: Run) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const worker = compiler
      const id = `preview-${++serial}`
      try {
        await withTimeout(worker.ready, WARMUP_TIMEOUT_MS)
        if (run !== active && run !== candidate) return
        const result = await withTimeout(
          worker.client.compileSource({
            source: run.files["App.jsx"],
            sourceKey: run.sourceKey,
            previewId: id,
            candidateRef: run.ref,
            includeComponents: props.includeComponents,
          })
        )
        if (run !== active && run !== candidate) return
        if (
          result.previewId !== id ||
          !sameCandidate(result.candidateRef, run.ref)
        ) {
          throw new Error("预览编译结果不匹配")
        }
        await mount(run, id, result)
      } catch (failure) {
        if (run !== active && run !== candidate) return
        run.frame?.dispose()
        run.frame = undefined
        const codeError =
          failure instanceof CompilerError && failure.kind === "code"
        if (!codeError && !(failure instanceof MountTimeout) && attempt === 0) {
          // Concurrent active and candidate runs share the same replacement.
          if (worker === compiler) {
            compiler.client.dispose()
            compiler = startCompiler()
          }
          publish()
          continue
        }
        if (run === candidate && run.ref) {
          candidate = null
          publish()
          if (codeError && failure.diagnostic) {
            props.onCandidateCodeError(run.ref, failure.diagnostic)
          } else if (failure instanceof MountTimeout) {
            props.onCandidateTimeout(run.ref, "预览挂载超时，请重新生成。")
          } else {
            props.onCandidateInfraError(
              run.ref,
              "预览环境加载失败，请稍后重试。"
            )
          }
        } else {
          reportActiveError("当前版本无法预览，请重新加载。")
        }
        return
      }
      if (active === run) {
        publish()
        publishIndex()
      } else if (candidate === run && run.ref) {
        props.onCandidateReady(run.ref, run.files)
      }
      return
    }
  }

  function discardCandidate(ref?: CandidateRef) {
    if (
      !candidate ||
      (ref && !sameCandidate(ref, candidate.ref)) ||
      candidate.promotingTo
    )
      return
    candidate.frame?.dispose()
    candidate = null
    publish()
  }

  async function loadActive(versionId: string | null, files: AppFiles | null) {
    candidate?.frame?.dispose()
    candidate = null
    active?.frame?.dispose()
    active = versionId && files ? { sourceKey: versionId, files } : null
    error = null
    if (confirmation || props.selectedTarget) clearSelection()
    else publish()
    publishIndex()
    if (active) await prepare(active)
  }

  async function reloadActiveVersion(versionId: string, files: AppFiles) {
    if (disposed) return
    // If persistence failed, memory is the only copy of the latest edits.
    if (storage.isPersistentAvailable()) {
      externalChange = false
      storage.reloadFromStorage()
    }
    await loadActive(versionId, files)
  }

  async function promoteCandidate(
    ref: CandidateRef,
    versionId: string,
    files: AppFiles
  ) {
    const run = candidate
    if (!run || run.promotingTo || !sameCandidate(ref, run.ref)) return
    run.promotingTo = versionId
    const frame = run.frame
    try {
      active?.frame?.bridge.freezeWrites()
      if (
        !frame?.ready ||
        files["App.jsx"] !== run.files["App.jsx"] ||
        files["styles.css"] !== run.files["styles.css"]
      ) {
        throw new Error("需要重新加载已保存版本")
      }
      await frame.bridge.promoteToActive()
    } catch {
      if (run === candidate) await reloadActiveVersion(versionId, files)
      return
    }
    if (candidate !== run) return
    const previous = active
    // Keep the same run object captured by the bridge's event handlers.
    run.sourceKey = versionId
    run.files = files
    run.ref = undefined
    run.promotingTo = undefined
    active = run
    candidate = null
    previous?.frame?.dispose()
    const { compiled } = frame
    compiled.elementIndex = compiled.elementIndex.map((element) => ({
      ...element,
      sourceKey: versionId,
    }))
    compiled.componentIndex = compiled.componentIndex.map((component) => ({
      ...component,
      sourceKey: versionId,
    }))
    frame.bridge.setInspectorEnabled(props.mode === "select")
    error = null
    clearSelection()
    publishIndex()
  }

  const actions: PreviewPromotionHandle = {
    discardCandidate,
    reloadActiveVersion,
    promoteCandidate,
  }

  function update(next: PreviewStageProps) {
    const previous = props
    props = next
    if (previous?.promotionRef !== next.promotionRef) {
      if (previous?.promotionRef) previous.promotionRef.current = null
      if (next.promotionRef) next.promotionRef.current = actions
    }
    if (
      !previous ||
      previous.activeVersionId !== next.activeVersionId ||
      Boolean(previous.activeFiles) !== Boolean(next.activeFiles)
    ) {
      if (
        !next.activeVersionId ||
        !next.activeFiles ||
        (active?.sourceKey !== next.activeVersionId &&
          candidate?.promotingTo !== next.activeVersionId)
      ) {
        void loadActive(next.activeVersionId, next.activeFiles)
      }
    }
    if (
      !sameCandidate(previous?.candidate?.ref, next.candidate?.ref) &&
      !candidate?.promotingTo
    ) {
      discardCandidate()
      if (
        next.candidate &&
        next.candidate.ref.baseVersionId === next.activeVersionId
      ) {
        const { files, ref } = next.candidate
        candidate = { sourceKey: ref.candidateId, files, ref }
        void prepare(candidate)
      }
    }
    if (previous?.mode !== next.mode) {
      active?.frame?.bridge.setInspectorEnabled(next.mode === "select")
      if (confirmation && next.mode !== "select") clearSelection()
    }
    if (previous?.selectedTarget && !next.selectedTarget)
      active?.frame?.bridge.clearSelection()
    if (
      next.selectedTarget &&
      previous?.activeVersionId === next.activeVersionId &&
      previous.selectedTarget !== next.selectedTarget &&
      isSelectionStale(next.selectedTarget.selection, next.activeVersionId)
    )
      clearSelection()
  }

  function dispose() {
    disposed = true
    if (props.promotionRef) props.promotionRef.current = null
    window.removeEventListener("keydown", handleEscape)
    detach()
    unsubscribe()
    active?.frame?.dispose()
    candidate?.frame?.dispose()
    active = null
    candidate = null
    compiler.client.dispose()
  }

  return { update, dispose, clearSelection, confirmTemplate, reloadStorage }
}

export function PreviewStage(props: PreviewStageProps) {
  const { projectId, visitorScope } = props
  const session = useRef<ReturnType<typeof createPreviewSession> | null>(null)
  const [view, setView] = useState<StageView | null>(null)
  useEffect(() => {
    const current = createPreviewSession(projectId, visitorScope, setView)
    session.current = current
    return () => {
      current.dispose()
      session.current = null
    }
  }, [projectId, visitorScope])
  useEffect(() => {
    session.current?.update(props)
  }, [props])

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col gap-2">
      {view?.error && (
        <Alert variant="destructive">
          <AlertCircleIcon />
          <AlertTitle>预览异常</AlertTitle>
          <AlertDescription>{view.error}</AlertDescription>
        </Alert>
      )}
      {view?.unsaved && (
        <Alert variant="destructive">
          <AlertCircleIcon />
          <AlertTitle>{STORAGE_UNSAVED_WARNING}</AlertTitle>
          <AlertDescription>
            请检查浏览器的本地存储权限和可用空间。
          </AlertDescription>
        </Alert>
      )}
      {view?.externalChange && (
        <Alert role="status">
          <RefreshCwIcon />
          <AlertTitle className="flex flex-wrap items-center gap-2">
            其他标签页已修改数据，点击
            <Button
              size="xs"
              variant="outline"
              onClick={() => void session.current?.reloadStorage()}
            >
              重新加载
            </Button>
          </AlertTitle>
        </Alert>
      )}
      <div className="relative flex min-h-48 min-w-0 flex-1 overflow-hidden">
        {!view?.active && !view?.error && (
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                {view?.loading || props.candidate ? (
                  <Spinner />
                ) : (
                  <AppWindowIcon />
                )}
              </EmptyMedia>
              <EmptyTitle>
                {view?.loading || props.candidate ? "正在准备预览" : "暂无预览"}
              </EmptyTitle>
              {!props.activeFiles && !props.candidate && (
                <EmptyDescription>
                  在对话中描述你想创建的应用。
                </EmptyDescription>
              )}
            </EmptyHeader>
          </Empty>
        )}
        {[view?.active, view?.candidate].map((frame) => {
          if (!frame) return null
          const hidden = frame === view?.candidate
          return (
            <iframe
              key={frame.id}
              ref={frame.iframe}
              title={hidden ? "候选预览" : "应用预览"}
              aria-hidden={hidden}
              inert={hidden}
              sandbox="allow-scripts"
              referrerPolicy="no-referrer"
              srcDoc={frame.srcDoc}
              className={cn(
                "absolute inset-0 size-full border-0",
                hidden && "pointer-events-none opacity-0"
              )}
            />
          )
        })}
      </div>
      <TemplateConfirmDialog
        open={Boolean(view?.confirmation)}
        label={view?.confirmation?.label ?? ""}
        onOpenChange={(open) => {
          if (!open) session.current?.clearSelection()
        }}
        onConfirm={() => session.current?.confirmTemplate()}
      />
    </div>
  )
}
