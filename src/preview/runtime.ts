import React from "react"
import { createRoot, type Root } from "react-dom/client"
import type {
  AppStateSnapshot,
  HostToPreviewMessage,
  InspectorHit,
  PreviewErrorPayload,
  PreviewRuntimeMode,
  PreviewToHostMessage,
} from "@/types"
import { createInspectorController } from "./inspector.ts"

type PreviewAppComponent = React.ComponentType
type UseAppStateHook = <T>(
  key: string,
  defaultValue: T
) => [T, (next: T | ((prev: T) => T)) => void]
type PreviewAppFactory = (
  reactLib: typeof React,
  useAppStateHook: UseAppStateHook
) => PreviewAppComponent | null

export interface PreviewInspectorController {
  setEnabled: (enabled: boolean) => void
  clearSelection: () => void
  dispose: () => void
}

export interface PreviewInspectorCallbacks {
  rootEl: HTMLElement
  onSelect: (hit: InspectorHit) => void
  onClear: () => void
}

function createPreviewInspector(
  callbacks: PreviewInspectorCallbacks
): PreviewInspectorController {
  const controller = createInspectorController({
    onSelect: callbacks.onSelect,
    onClear: callbacks.onClear,
  })
  return {
    setEnabled(enabled: boolean) {
      if (enabled) {
        controller.enable()
      } else {
        controller.disable()
      }
    },
    clearSelection() {
      controller.clearSelection()
    },
    dispose() {
      controller.dispose()
    },
  }
}

declare global {
  interface Window {
    __registerPreviewApp?: (factory: PreviewAppFactory) => void
  }
}

const MISSING = Symbol("APP_STATE_MISSING")

interface AppStateStoreRuntime {
  subscribeKey: (key: string, listener: () => void) => () => void
  getValue: (key: string) => unknown
  setValue: <T>(
    key: string,
    defaultValue: T,
    nextOrUpdater: T | ((prev: T) => T)
  ) => void
}

let activeAppStateStore: AppStateStoreRuntime | null = null

const useAppState: UseAppStateHook = function useAppState<T>(
  key: string,
  defaultValue: T
): [T, (next: T | ((prev: T) => T)) => void] {
  const defaultValueRef = React.useRef(defaultValue)
  defaultValueRef.current = defaultValue

  const subscribe = React.useCallback(
    (onStoreChange: () => void) =>
      activeAppStateStore
        ? activeAppStateStore.subscribeKey(key, onStoreChange)
        : () => {},
    [key]
  )

  const getSnapshot = React.useCallback(
    () => (activeAppStateStore ? activeAppStateStore.getValue(key) : MISSING),
    [key]
  )

  // Never writes defaultValue back to store or host on mount.
  const raw = React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const value = (raw === MISSING ? defaultValue : raw) as T

  const setState = React.useCallback(
    (nextOrUpdater: T | ((prev: T) => T)) => {
      activeAppStateStore?.setValue(key, defaultValueRef.current, nextOrUpdater)
    },
    [key]
  )

  return [value, setState]
}

const WRAPPER_HEADER =
  'window.__registerPreviewApp(function(React, useAppState) {\n"use strict";\n'
const WRAPPER_FOOTER = '\nreturn typeof App === "function" ? App : null;\n});\n'
const WRAPPER_LINE_OFFSET = 2

interface StoreEntryListeners {
  byKey: Map<string, Set<() => void>>
}

function readPreviewId(): string {
  const rootEl = document.getElementById("root")
  const attrId = rootEl?.getAttribute("data-preview-id")
  if (attrId && attrId.trim().length > 0) {
    return attrId.trim()
  }
  return "preview-unknown"
}

function scheduleNextFrame(callback: () => void): void {
  let done = false
  const run = () => {
    if (done) {
      return
    }
    done = true
    callback()
  }
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(run)
  }
  if (typeof document !== "undefined" && document.hidden) {
    setTimeout(run, 32)
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function extractBlobLocation(
  stack: string | undefined,
  blobUrl: string | null
): { line?: number; column?: number; rawLine?: number } {
  if (!stack || !blobUrl) {
    return {}
  }
  const pattern = new RegExp(`${escapeRegExp(blobUrl)}:(\\d+):(\\d+)`)
  const match = stack.match(pattern)
  if (!match) {
    return {}
  }
  const rawLine = Number.parseInt(match[1], 10)
  const column = Number.parseInt(match[2], 10)
  if (!Number.isFinite(rawLine)) {
    return {}
  }
  return {
    rawLine,
    line: Math.max(1, rawLine - WRAPPER_LINE_OFFSET),
    column: Number.isFinite(column) ? column : undefined,
  }
}

interface CommitNotifierProps {
  onCommit: () => void
  children?: React.ReactNode
}

function CommitNotifier({ onCommit, children }: CommitNotifierProps) {
  const committedRef = React.useRef(false)
  React.useLayoutEffect(() => {
    if (!committedRef.current) {
      committedRef.current = true
      onCommit()
    }
  }, [onCommit])
  return children ?? null
}

interface ErrorBoundaryProps {
  onError: (error: Error, componentStack: string) => void
  children?: React.ReactNode
}

interface ErrorBoundaryState {
  error: Error | null
}

class PreviewErrorBoundary extends React.Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  constructor(props: ErrorBoundaryProps) {
    super(props)
    this.state = { error: null }
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error }
  }

  override componentDidCatch(error: Error, info: React.ErrorInfo): void {
    this.props.onError(error, info.componentStack ?? "")
  }

  override render(): React.ReactNode {
    if (this.state.error) {
      return React.createElement(
        "div",
        {
          role: "alert",
          style: {
            margin: "20px auto",
            maxWidth: "640px",
            padding: "16px 18px",
            borderRadius: "10px",
            border: "1px solid #fecaca",
            backgroundColor: "#fef2f2",
            color: "#991b1b",
            fontFamily:
              '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
          },
        },
        React.createElement(
          "h2",
          { style: { margin: "0 0 8px", fontSize: "16px", fontWeight: 700 } },
          "应用渲染异常"
        ),
        React.createElement(
          "p",
          { style: { margin: "0 0 8px", fontSize: "14px", lineHeight: 1.5 } },
          this.state.error.message || String(this.state.error)
        ),
        this.state.error.stack
          ? React.createElement(
              "pre",
              {
                style: {
                  margin: 0,
                  padding: "10px",
                  overflowX: "auto",
                  borderRadius: "6px",
                  backgroundColor: "#ffffff",
                  border: "1px solid #fee2e2",
                  color: "#7f1d1d",
                  fontSize: "12px",
                  lineHeight: 1.45,
                },
              },
              this.state.error.stack
            )
          : null
      )
    }
    return this.props.children
  }
}

function bootstrapPreviewRuntime(): void {
  const previewId = readPreviewId()
  const rootEl = document.getElementById("root")

  let port: MessagePort | null = null
  let reactRoot: Root | null = null
  let currentMode: PreviewRuntimeMode = "candidate"
  let currentMountId = 0
  let mountErrored = false
  let loadingBlobUrl: string | null = null
  let activeBlobUrl: string | null = null
  let evalErrorDuringLoad = false

  // Reactive internal state store backing useAppState via useSyncExternalStore.
  const stateMap = new Map<string, unknown>()
  const listenerRegistry: StoreEntryListeners = { byKey: new Map() }
  let storeRevision = 0

  function postToHost(message: PreviewToHostMessage): void {
    if (!port || currentMode === "disposed") {
      return
    }
    port.postMessage(message)
  }

  function reportError(payload: PreviewErrorPayload): void {
    mountErrored = true
    postToHost({
      type: "preview-error",
      previewId,
      error: payload,
    })
  }

  const inspector: PreviewInspectorController | null = rootEl
    ? createPreviewInspector({
        rootEl,
        onSelect: (hit) => {
          postToHost({
            type: "inspector-select",
            previewId,
            hit,
          })
        },
        onClear: () => {
          postToHost({
            type: "inspector-clear",
            previewId,
          })
        },
      })
    : null

  function notifyKey(key: string): void {
    const subs = listenerRegistry.byKey.get(key)
    if (!subs) {
      return
    }
    for (const listener of subs) {
      listener()
    }
  }

  function notifyAllKeys(): void {
    for (const subs of listenerRegistry.byKey.values()) {
      for (const listener of subs) {
        listener()
      }
    }
  }

  function applySnapshot(snapshot: AppStateSnapshot, revision?: number): void {
    stateMap.clear()
    for (const [k, v] of Object.entries(snapshot)) {
      stateMap.set(k, v)
    }
    if (typeof revision === "number") {
      storeRevision = revision
    }
    notifyAllKeys()
  }

  function subscribeKey(key: string, listener: () => void): () => void {
    let subs = listenerRegistry.byKey.get(key)
    if (!subs) {
      subs = new Set()
      listenerRegistry.byKey.set(key, subs)
    }
    subs.add(listener)
    return () => {
      const current = listenerRegistry.byKey.get(key)
      if (!current) {
        return
      }
      current.delete(listener)
      if (current.size === 0) {
        listenerRegistry.byKey.delete(key)
      }
    }
  }

  activeAppStateStore = {
    subscribeKey,
    getValue(key: string): unknown {
      return stateMap.has(key) ? stateMap.get(key) : MISSING
    },
    setValue<T>(
      key: string,
      defaultValue: T,
      nextOrUpdater: T | ((prev: T) => T)
    ): void {
      if (currentMode !== "active") {
        // Candidate and disposed modes strictly block emitting state-set to host.
        postToHost({
          type: "state-write-blocked",
          previewId,
          key,
          mode: currentMode,
        })
        return
      }

      const current = (
        stateMap.has(key) ? stateMap.get(key) : defaultValue
      ) as T
      const nextValue =
        typeof nextOrUpdater === "function"
          ? (nextOrUpdater as (prev: T) => T)(current)
          : nextOrUpdater

      stateMap.set(key, nextValue)
      storeRevision += 1
      notifyKey(key)

      postToHost({
        type: "state-set",
        previewId,
        key,
        value: nextValue,
        revision: storeRevision,
      })
    },
  }

  function ensureUserStyleElement(): HTMLStyleElement {
    let styleEl = document.getElementById(
      "__preview_user_style__"
    ) as HTMLStyleElement | null
    if (!styleEl) {
      styleEl = document.createElement("style")
      styleEl.id = "__preview_user_style__"
      document.head.appendChild(styleEl)
    }
    return styleEl
  }

  function handleWindowError(event: ErrorEvent): void {
    const isBlobScript =
      (loadingBlobUrl !== null && event.filename === loadingBlobUrl) ||
      (activeBlobUrl !== null && event.filename === activeBlobUrl)

    if (loadingBlobUrl !== null) {
      evalErrorDuringLoad = true
    }

    const rawLine =
      typeof event.lineno === "number" && event.lineno > 0
        ? event.lineno
        : undefined
    const adjustedLine =
      rawLine !== undefined && isBlobScript
        ? Math.max(1, rawLine - WRAPPER_LINE_OFFSET)
        : rawLine

    const err = event.error instanceof Error ? event.error : null
    const errStack = err?.stack
    const fallbackLoc =
      adjustedLine === undefined
        ? extractBlobLocation(errStack, activeBlobUrl ?? loadingBlobUrl)
        : {}

    reportError({
      kind: loadingBlobUrl !== null ? "script" : "runtime",
      name: err?.name || (loadingBlobUrl !== null ? "ScriptError" : "Error"),
      message: event.message || err?.message || "Unhandled runtime error",
      line: adjustedLine ?? fallbackLoc.line,
      rawLine: rawLine ?? fallbackLoc.rawLine,
      column:
        typeof event.colno === "number" && event.colno > 0
          ? event.colno
          : fallbackLoc.column,
    })
  }

  function handleUnhandledRejection(event: PromiseRejectionEvent): void {
    const reason = event.reason
    const err = reason instanceof Error ? reason : null
    const name = err?.name || "UnhandledRejection"
    const message = err
      ? err.message
      : typeof reason === "string"
        ? reason
        : "Unhandled promise rejection"
    const loc = extractBlobLocation(err?.stack, activeBlobUrl)

    reportError({
      kind: "unhandledrejection",
      name,
      message,
      line: loc.line,
      rawLine: loc.rawLine,
      column: loc.column,
    })
  }

  window.addEventListener("error", handleWindowError)
  window.addEventListener("unhandledrejection", handleUnhandledRejection)

  function handleMount(
    msg: Extract<HostToPreviewMessage, { type: "mount" }>
  ): void {
    if (msg.mode === "disposed") {
      handleDispose()
      return
    }
    if (!rootEl) {
      reportError({
        kind: "render",
        name: "MountError",
        message: "Missing #root container inside preview document.",
      })
      return
    }

    currentMountId += 1
    const mountId = currentMountId
    mountErrored = false
    evalErrorDuringLoad = false
    currentMode = msg.mode
    inspector?.clearSelection()

    // Inject user CSS strictly via textContent (never innerHTML or srcDoc interpolation).
    const styleEl = ensureUserStyleElement()
    styleEl.textContent = msg.css

    // Hydrate store from host snapshot before rendering user code.
    applySnapshot(msg.snapshot)

    let registeredFactory: PreviewAppFactory | null = null
    window.__registerPreviewApp = (factory: PreviewAppFactory) => {
      registeredFactory = factory
    }

    const wrappedJs = `${WRAPPER_HEADER}${msg.js}${WRAPPER_FOOTER}`
    const blob = new Blob([wrappedJs], { type: "text/javascript" })
    const blobUrl = URL.createObjectURL(blob)
    loadingBlobUrl = blobUrl
    activeBlobUrl = blobUrl

    const scriptEl = document.createElement("script")
    scriptEl.src = blobUrl
    scriptEl.async = false

    const cleanupBlobScript = () => {
      loadingBlobUrl = null
      delete window.__registerPreviewApp
      URL.revokeObjectURL(blobUrl)
      scriptEl.remove()
    }

    scriptEl.onload = () => {
      cleanupBlobScript()

      if (mountId !== currentMountId || currentMode === "disposed") {
        return
      }
      if (evalErrorDuringLoad) {
        return
      }
      if (typeof registeredFactory !== "function") {
        reportError({
          kind: "script",
          name: "MissingAppError",
          message: "Compiled preview script did not register an App factory.",
        })
        return
      }

      let AppComponent: PreviewAppComponent | null = null
      try {
        AppComponent = registeredFactory(React, useAppState)
      } catch (err) {
        const errorObj = err instanceof Error ? err : null
        const loc = extractBlobLocation(errorObj?.stack, blobUrl)
        reportError({
          kind: "script",
          name: errorObj?.name || "ScriptError",
          message: errorObj?.message || String(err),
          line: loc.line,
          rawLine: loc.rawLine,
          column: loc.column,
        })
        return
      }

      if (typeof AppComponent !== "function") {
        reportError({
          kind: "script",
          name: "MissingAppError",
          message: "Top-level function App() was not defined.",
        })
        return
      }

      if (!reactRoot) {
        reactRoot = createRoot(rootEl)
      }

      const handleRenderError = (error: Error, componentStack: string) => {
        if (mountId !== currentMountId) {
          return
        }
        const loc = extractBlobLocation(error.stack, blobUrl)
        reportError({
          kind: "render",
          name: error.name || "RenderError",
          message: error.message || String(error),
          line: loc.line,
          rawLine: loc.rawLine,
          column: loc.column,
          componentStack,
        })
      }

      const handleCommit = () => {
        // Emit preview-ready ONLY on the next animation frame AFTER commit
        // when #root has non-empty content and zero errors occurred.
        scheduleNextFrame(() => {
          if (
            mountId !== currentMountId ||
            mountErrored ||
            currentMode === "disposed"
          ) {
            return
          }
          const textContent = rootEl.textContent
          const hasContent =
            rootEl.childElementCount > 0 || textContent.trim().length > 0
          if (!hasContent) {
            reportError({
              kind: "render",
              name: "EmptyPreviewError",
              message: "Preview rendered empty #root content.",
            })
            return
          }
          postToHost({
            type: "preview-ready",
            previewId,
            mountedAt: Date.now(),
          })
        })
      }

      reactRoot.render(
        React.createElement(
          PreviewErrorBoundary,
          { key: mountId, onError: handleRenderError },
          React.createElement(
            CommitNotifier,
            { onCommit: handleCommit },
            React.createElement(AppComponent)
          )
        )
      )
    }

    scriptEl.onerror = () => {
      cleanupBlobScript()
      if (mountId !== currentMountId || currentMode === "disposed") {
        return
      }
      reportError({
        kind: "script",
        name: "ScriptLoadError",
        message: "Failed to load preview Blob script.",
      })
    }

    document.head.appendChild(scriptEl)
  }

  let bootRetryTimer: ReturnType<typeof setInterval> | null = null

  function stopBootRetry(): void {
    if (bootRetryTimer !== null) {
      clearInterval(bootRetryTimer)
      bootRetryTimer = null
    }
  }

  function handleDispose(): void {
    stopBootRetry()
    currentMode = "disposed"
    inspector?.dispose()
    window.removeEventListener("error", handleWindowError)
    window.removeEventListener("unhandledrejection", handleUnhandledRejection)
    if (reactRoot) {
      reactRoot.unmount()
      reactRoot = null
    }
    const styleEl = document.getElementById("__preview_user_style__")
    if (styleEl) {
      styleEl.textContent = ""
    }
    if (port) {
      port.onmessage = null
      port.close()
      port = null
    }
  }

  function handlePortMessage(event: MessageEvent): void {
    const msg = event.data as HostToPreviewMessage | null | undefined
    if (!msg || typeof msg !== "object" || currentMode === "disposed") {
      return
    }
    if (msg.previewId !== previewId) {
      return
    }

    switch (msg.type) {
      case "mount": {
        handleMount(msg)
        break
      }

      case "state-sync": {
        applySnapshot(msg.snapshot, msg.revision)
        const revision = msg.revision
        scheduleNextFrame(() => {
          postToHost({
            type: "sync-ack",
            previewId,
            revision,
          })
        })
        break
      }

      case "set-mode": {
        if (msg.mode === "disposed") {
          handleDispose()
          return
        }
        currentMode = msg.mode
        break
      }

      case "set-inspector": {
        inspector?.setEnabled(Boolean(msg.enabled))
        break
      }

      case "clear-selection": {
        inspector?.clearSelection()
        break
      }

      case "dispose": {
        handleDispose()
        break
      }
    }
  }

  function handleInitialPortTransfer(event: MessageEvent): void {
    if (event.source !== window.parent) {
      return
    }
    const raw = event.data as Record<string, unknown> | null | undefined
    if (
      !raw ||
      typeof raw !== "object" ||
      raw.type !== "preview-init-port" ||
      raw.previewId !== previewId
    ) {
      return
    }
    if (event.ports.length === 0) {
      return
    }
    const transferredPort = event.ports[0]

    stopBootRetry()
    window.removeEventListener("message", handleInitialPortTransfer)
    port = transferredPort
    port.onmessage = handlePortMessage
    port.start()

    postToHost({
      type: "port-ready",
      previewId,
    })
  }

  window.addEventListener("message", handleInitialPortTransfer)

  // Initial boot handshake over window.parent.postMessage('*', no secrets).
  // Bounded retry until parent transfers the MessageChannel port.
  const bootMessage = {
    type: "preview-boot",
    previewId,
  }
  const sendBoot = () => {
    if (port || currentMode === "disposed") {
      stopBootRetry()
      return
    }
    window.parent.postMessage(bootMessage, "*")
  }

  let bootAttempts = 0
  sendBoot()
  bootRetryTimer = setInterval(() => {
    bootAttempts += 1
    if (port || currentMode === "disposed" || bootAttempts >= 60) {
      stopBootRetry()
      return
    }
    sendBoot()
  }, 50)
}

bootstrapPreviewRuntime()
