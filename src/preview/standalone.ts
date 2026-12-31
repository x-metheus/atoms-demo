import {
  createPreviewBridge,
  createPreviewSrcDoc,
  type IframeLike,
} from "./bridge.ts"
import { createAppStateStorage, STORAGE_UNSAVED_WARNING } from "./storage.ts"

interface StandalonePreviewOptions {
  projectId: string
  js: string
  css: string
  iframe: () => IframeLike | null
  onReady: () => void
  onError: (message: string) => void
  onWarning: (warning: string | null) => void
}

let serial = 0

/** Connect the host before exposing the trusted document to the iframe. */
export function mountStandalonePreview({
  projectId,
  js,
  css,
  iframe,
  onReady,
  onError,
  onWarning,
}: StandalonePreviewOptions) {
  const previewId = `standalone-${++serial}`
  const { srcDoc } = createPreviewSrcDoc(previewId)
  const storage = createAppStateStorage({ projectId })
  const detach = storage.attachCrossTabListener(window)
  onWarning(storage.getWarning())

  const bridge = createPreviewBridge({
    previewId,
    iframe,
    storage,
    windowTarget: window,
    autoSyncCrossTab: true,
    onPortReady: () => bridge.mount({ js, css, mode: "active" }),
    onReady: () => {
      clearTimeout(timer)
      onReady()
    },
    onError: ({ name, message }) => {
      clearTimeout(timer)
      const detail = [name.slice(0, 64), message.slice(0, 360)]
        .map((text) => text.replace(/\p{Cc}/gu, " ").trim())
        .filter(Boolean)
        .join(" · ")
      onError(detail || "应用运行时发生错误。")
    },
    onStatePersisted: ({ warning }) => onWarning(warning),
    onWriteRejected: () => onWarning(STORAGE_UNSAVED_WARNING),
  })
  const timer = setTimeout(() => {
    dispose()
    onError("应用加载超时，请重新加载。")
  }, 8000)

  function dispose() {
    clearTimeout(timer)
    bridge.dispose()
    detach()
  }

  return { previewId, srcDoc, dispose }
}
