import type {
  HostToPreviewMessage,
  InspectorHit,
  PreviewErrorPayload,
  PreviewLifecycle,
  PreviewToHostMessage,
} from "@/types"
import previewRuntimeBundle from "./generated/preview-runtime.iife.js?raw"
import type { AppStateStorage } from "./storage"

export interface TrustedSrcDocResult {
  srcDoc: string
  csp: string
  scriptHash: string
  previewId: string
  scriptByteLength: number
}

export interface BridgeEvent {
  timestamp: number
  previewId: string
  type:
    | "boot-received"
    | "boot-rejected"
    | "port-transferred"
    | "port-ready"
    | "mount-sent"
    | "preview-ready"
    | "preview-error"
    | "state-persisted"
    | "write-rejected"
    | "runtime-write-blocked"
    | "state-sync-sent"
    | "sync-ack"
    | "lifecycle-changed"
    | "inspector-select"
    | "inspector-clear"
    | "disposed"
  detail: string
  payload?: unknown
}

export interface ContentWindowLike {
  postMessage: (
    message: unknown,
    targetOrigin: string,
    transfer?: Transferable[]
  ) => void
}

export interface IframeLike {
  readonly contentWindow: ContentWindowLike | null
}

export interface WindowMessageTargetLike {
  addEventListener: (
    type: "message",
    listener: (event: MessageEvent) => void
  ) => void
  removeEventListener: (
    type: "message",
    listener: (event: MessageEvent) => void
  ) => void
}

export interface MountPayload {
  js: string
  css: string
  mode: "candidate" | "active"
}

export interface PreviewSessionSnapshot {
  previewId: string
  lifecycle: PreviewLifecycle
  portConnected: boolean
  portReady: boolean
  lastRevision: number
}

export interface CreatePreviewBridgeOptions {
  previewId: string
  iframe: IframeLike | (() => IframeLike | null)
  storage: AppStateStorage
  windowTarget?: WindowMessageTargetLike | null
  autoSyncCrossTab?: boolean
  onPortReady?: () => void
  onReady?: (payload: { previewId: string; mountedAt: number }) => void
  onError?: (error: PreviewErrorPayload) => void
  onLifecycleChange?: (next: PreviewLifecycle, prev: PreviewLifecycle) => void
  onStatePersisted?: (info: {
    key: string
    revision: number
    ok: boolean
    warning: string | null
  }) => void
  onWriteRejected?: (info: {
    key: string
    reason: string
    lifecycle: PreviewLifecycle
  }) => void
  onInspectorSelect?: (hit: InspectorHit) => void
  onInspectorClear?: () => void
  onEvent?: (event: BridgeEvent) => void
}

export interface PreviewBridge {
  readonly previewId: string
  getLifecycle: () => PreviewLifecycle
  getSession: () => PreviewSessionSnapshot
  mount: (payload: MountPayload) => void
  syncState: (timeoutMs?: number) => Promise<{ revision: number }>
  freezeWrites: () => void
  promoteToActive: (timeoutMs?: number) => Promise<{ revision: number }>
  setInspectorEnabled: (enabled: boolean) => void
  clearSelection: () => void
  dispose: () => void
  subscribe: (listener: (event: BridgeEvent) => void) => () => void
  handleWindowMessage: (event: Pick<MessageEvent, "source" | "data">) => void
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

const BASE64_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"

function bytesToBase64(bytes: Uint8Array): string {
  let out = ""
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]
    const has1 = i + 1 < bytes.length
    const has2 = i + 2 < bytes.length
    const b1 = has1 ? bytes[i + 1] : 0
    const b2 = has2 ? bytes[i + 2] : 0
    const triple = (b0 << 16) | (b1 << 8) | b2
    out += BASE64_ALPHABET[(triple >>> 18) & 63]
    out += BASE64_ALPHABET[(triple >>> 12) & 63]
    out += has1 ? BASE64_ALPHABET[(triple >>> 6) & 63] : "="
    out += has2 ? BASE64_ALPHABET[triple & 63] : "="
  }
  return out
}

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n))
}

/**
 * Synchronous pure-JS FIPS 180-4 SHA-256 returning a base64 digest.
 * Works identically in SSR, non-HTTPS browsers (without crypto.subtle), and Node.
 */
export function sha256Base64(input: string): string {
  const utf8 = new TextEncoder().encode(input)
  const bitLen = utf8.length * 8
  const totalLen = Math.ceil((utf8.length + 9) / 64) * 64
  const padded = new Uint8Array(totalLen)
  padded.set(utf8)
  padded[utf8.length] = 0x80

  const view = new DataView(padded.buffer)
  const highBits = Math.floor(bitLen / 0x100000000)
  const lowBits = bitLen >>> 0
  view.setUint32(totalLen - 8, highBits, false)
  view.setUint32(totalLen - 4, lowBits, false)

  let h0 = 0x6a09e667
  let h1 = 0xbb67ae85
  let h2 = 0x3c6ef372
  let h3 = 0xa54ff53a
  let h4 = 0x510e527f
  let h5 = 0x9b05688c
  let h6 = 0x1f83d9ab
  let h7 = 0x5be0cd19

  const w = new Uint32Array(64)

  for (let offset = 0; offset < totalLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false)
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3)
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10)
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0
    }

    let a = h0
    let b = h1
    let c = h2
    let d = h3
    let e = h4
    let f = h5
    let g = h6
    let h = h7

    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)
      const ch = (e & f) ^ (~e & g)
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (S0 + maj) >>> 0

      h = g
      g = f
      f = e
      e = (d + temp1) >>> 0
      d = c
      c = b
      b = a
      a = (temp1 + temp2) >>> 0
    }

    h0 = (h0 + a) >>> 0
    h1 = (h1 + b) >>> 0
    h2 = (h2 + c) >>> 0
    h3 = (h3 + d) >>> 0
    h4 = (h4 + e) >>> 0
    h5 = (h5 + f) >>> 0
    h6 = (h6 + g) >>> 0
    h7 = (h7 + h) >>> 0
  }

  const digest = new Uint8Array(32)
  const digestView = new DataView(digest.buffer)
  digestView.setUint32(0, h0, false)
  digestView.setUint32(4, h1, false)
  digestView.setUint32(8, h2, false)
  digestView.setUint32(12, h3, false)
  digestView.setUint32(16, h4, false)
  digestView.setUint32(20, h5, false)
  digestView.setUint32(24, h6, false)
  digestView.setUint32(28, h7, false)

  return bytesToBase64(digest)
}

/**
 * Normalizes line endings to LF (matching HTML5 script parsing) and escapes
 * any `</script` sequence case-insensitively so it can never close `<script>`.
 */
export function escapeInlineScript(runtimeCode: string): string {
  return runtimeCode.replace(/\r\n?/g, "\n").replace(/<\/(script)/gi, "<\\/$1")
}

/**
 * Builds the trusted inline `srcDoc` containing ONLY the prebuilt runtime IIFE
 * and its exact SHA-256 CSP policy. User JS and CSS are NEVER interpolated here.
 */
export function buildTrustedSrcDoc(
  runtimeCode: string,
  previewId: string
): TrustedSrcDocResult {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(previewId)) {
    throw new Error(`Invalid previewId: "${previewId}"`)
  }

  const safeRuntime = escapeInlineScript(runtimeCode)
  const scriptHash = sha256Base64(safeRuntime)
  const scriptByteLength = new TextEncoder().encode(safeRuntime).length

  const csp =
    `default-src 'none'; ` +
    `script-src 'sha256-${scriptHash}' blob:; ` +
    `style-src 'unsafe-inline'; ` +
    `img-src data: blob:; ` +
    `font-src data:; ` +
    `connect-src 'none'; ` +
    `form-action 'none'; ` +
    `object-src 'none'; ` +
    `frame-src 'none';`

  const srcDoc =
    `<!doctype html>` +
    `<html lang="zh-CN">` +
    `<head>` +
    `<meta charset="utf-8" />` +
    `<meta name="viewport" content="width=device-width, initial-scale=1" />` +
    `<meta http-equiv="Content-Security-Policy" content="${csp}" />` +
    `<title>应用预览</title>` +
    `<style id="__preview_base_style__">` +
    `html,body,#root{margin:0;padding:0;min-height:100%;}` +
    `body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;}` +
    `</style>` +
    `<style id="__preview_user_style__"></style>` +
    `</head>` +
    `<body>` +
    `<div id="root" data-preview-id="${previewId}"></div>` +
    `<script>${safeRuntime}</script>` +
    `</body>` +
    `</html>`

  return {
    srcDoc,
    csp,
    scriptHash,
    previewId,
    scriptByteLength,
  }
}

export function getPreviewRuntimeBundle(): string {
  return previewRuntimeBundle
}

export function createPreviewSrcDoc(previewId: string): TrustedSrcDocResult {
  return buildTrustedSrcDoc(getPreviewRuntimeBundle(), previewId)
}

const VALID_LIFECYCLE_TRANSITIONS: Record<
  PreviewLifecycle,
  readonly PreviewLifecycle[]
> = {
  preparing: ["candidate", "active", "disposed"],
  candidate: ["candidate", "active", "disposed"],
  active: ["active", "disposed"],
  disposed: [],
}

export function canTransitionLifecycle(
  from: PreviewLifecycle,
  to: PreviewLifecycle
): boolean {
  return VALID_LIFECYCLE_TRANSITIONS[from].includes(to)
}

const MAX_STATE_SET_BYTES = 256 * 1024

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

function isPortMessage(
  msg: unknown,
  previewId: string
): msg is PreviewToHostMessage {
  if (!isRecord(msg) || msg.previewId !== previewId) return false

  switch (msg.type) {
    case "port-ready":
    case "inspector-clear":
      return true
    case "preview-ready":
      return Number.isFinite(msg.mountedAt)
    case "preview-error": {
      const error = msg.error
      return (
        isRecord(error) &&
        (error.kind === "render" ||
          error.kind === "runtime" ||
          error.kind === "script" ||
          error.kind === "unhandledrejection") &&
        typeof error.name === "string" &&
        typeof error.message === "string" &&
        (error.componentStack === undefined ||
          typeof error.componentStack === "string") &&
        [error.line, error.rawLine, error.column].every(
          (value) => value === undefined || (isRevision(value) && value > 0)
        )
      )
    }
    case "state-write-blocked":
      return (
        typeof msg.key === "string" &&
        (msg.mode === "active" ||
          msg.mode === "candidate" ||
          msg.mode === "disposed")
      )
    case "state-set":
      return (
        typeof msg.key === "string" &&
        Object.hasOwn(msg, "value") &&
        isRevision(msg.revision)
      )
    case "sync-ack":
      return isRevision(msg.revision)
    case "inspector-select": {
      const hit = msg.hit
      return (
        isRecord(hit) &&
        typeof hit.elementId === "string" &&
        /^[\w:-]{1,128}$/.test(hit.elementId) &&
        typeof hit.tag === "string" &&
        /^[a-z][\w.:-]{0,127}$/.test(hit.tag) &&
        typeof hit.text === "string" &&
        hit.text.length <= 60 &&
        isRevision(hit.matches) &&
        hit.matches > 0 &&
        isRecord(hit.rect) &&
        Number.isFinite(hit.rect.top) &&
        Number.isFinite(hit.rect.left) &&
        typeof hit.rect.width === "number" &&
        Number.isFinite(hit.rect.width) &&
        hit.rect.width >= 0 &&
        typeof hit.rect.height === "number" &&
        Number.isFinite(hit.rect.height) &&
        hit.rect.height >= 0
      )
    }
    default:
      return false
  }
}

function fitsStateLimit(message: PreviewToHostMessage): boolean {
  try {
    const serialized = JSON.stringify(message)
    return (
      serialized.length <= MAX_STATE_SET_BYTES &&
      new TextEncoder().encode(serialized).byteLength <= MAX_STATE_SET_BYTES
    )
  } catch {
    // Structured cloning also accepts cyclic objects and BigInts, unlike JSON.
    return false
  }
}

interface PendingSync {
  id: number
  revision: number
  resolve: (result: { revision: number }) => void
  reject: (reason: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export function createPreviewBridge(
  options: CreatePreviewBridgeOptions
): PreviewBridge {
  const { previewId, storage } = options
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(previewId)) {
    throw new Error(`Invalid previewId: "${previewId}"`)
  }

  const defaultWindow: WindowMessageTargetLike | null =
    typeof window !== "undefined" ? window : null
  const windowTarget: WindowMessageTargetLike | null =
    options.windowTarget !== undefined ? options.windowTarget : defaultWindow

  let lifecycle: PreviewLifecycle = "preparing"
  let port: MessagePort | null = null
  let portReady = false
  let lastRevision = storage.getRevision()
  // A direct mount starts at zero. Only state-sync seeds the frame's counter.
  let lastWriteRevision = 0
  let writesFrozen = false
  let pendingMount: MountPayload | null = null
  let desiredInspectorEnabled = false
  let syncSeq = 0

  const pendingSyncs = new Map<number, PendingSync>()
  const listeners = new Set<(event: BridgeEvent) => void>()

  function resolveIframe(): IframeLike | null {
    return typeof options.iframe === "function"
      ? options.iframe()
      : options.iframe
  }

  function emit(
    type: BridgeEvent["type"],
    detail: string,
    payload?: unknown
  ): void {
    const event: BridgeEvent = {
      timestamp: Date.now(),
      previewId,
      type,
      detail,
      payload,
    }
    options.onEvent?.(event)
    for (const listener of listeners) {
      listener(event)
    }
  }

  function transitionLifecycle(next: PreviewLifecycle): void {
    if (!canTransitionLifecycle(lifecycle, next)) {
      throw new Error(
        `Invalid preview lifecycle transition for ${previewId}: ${lifecycle} -> ${next}`
      )
    }
    const prev = lifecycle
    lifecycle = next
    if (prev !== next) {
      emit("lifecycle-changed", `${prev} -> ${next}`, { from: prev, to: next })
      options.onLifecycleChange?.(next, prev)
    }
  }

  function postMessage(message: HostToPreviewMessage): void {
    if (!port || lifecycle === "disposed") {
      throw new Error(`Preview port not connected for ${previewId}`)
    }
    port.postMessage(message)
  }

  function sendMountInternal(payload: MountPayload): void {
    transitionLifecycle(payload.mode)
    const snapshot = storage.getSnapshot()
    lastRevision = storage.getRevision()
    postMessage({
      type: "mount",
      previewId,
      js: payload.js,
      css: payload.css,
      snapshot,
      mode: payload.mode,
    })
    emit(
      "mount-sent",
      `Mounted in ${payload.mode} mode (rev ${lastRevision}, js ${payload.js.length}B, css ${payload.css.length}B)`,
      { mode: payload.mode, revision: lastRevision }
    )
  }

  function handlePortMessage(msg: unknown): void {
    if (lifecycle === "disposed" || !isPortMessage(msg, previewId)) return
    if (msg.type !== "port-ready" && !portReady) return

    switch (msg.type) {
      case "port-ready": {
        if (portReady) return
        portReady = true
        emit("port-ready", "MessageChannel port acknowledged by iframe runtime")
        options.onPortReady?.()

        if (desiredInspectorEnabled) {
          postMessage({
            type: "set-inspector",
            previewId,
            enabled: true,
          })
        }

        if (pendingMount) {
          const queued = pendingMount
          pendingMount = null
          sendMountInternal(queued)
        }
        break
      }

      case "preview-ready": {
        if (lifecycle === "preparing") return
        emit(
          "preview-ready",
          `Preview rendered non-empty content at ${msg.mountedAt}`,
          msg
        )
        options.onReady?.({
          previewId: msg.previewId,
          mountedAt: msg.mountedAt,
        })
        break
      }

      case "preview-error": {
        emit(
          "preview-error",
          `[${msg.error.kind}] ${msg.error.name}: ${msg.error.message}`,
          msg.error
        )
        options.onError?.(msg.error)
        break
      }

      case "state-write-blocked": {
        emit(
          "runtime-write-blocked",
          `Iframe runtime blocked state write to "${msg.key}" in ${msg.mode} mode`,
          msg
        )
        break
      }

      case "state-set": {
        let reason: string | undefined
        if (lifecycle !== "active" || writesFrozen) {
          reason = writesFrozen
            ? "Frame writes frozen"
            : `Inactive frame (${lifecycle})`
        } else if (!msg.key || msg.key.startsWith("__")) {
          reason = "Invalid state key"
        } else if (msg.revision <= lastWriteRevision) {
          reason = "Stale state revision"
        } else if (!fitsStateLimit(msg)) {
          reason = "State payload is not JSON or exceeds 256 KiB"
        }
        if (reason) {
          const info = { key: msg.key, reason, lifecycle }
          emit("write-rejected", reason, info)
          options.onWriteRejected?.(info)
          return
        }
        lastWriteRevision = msg.revision
        const result = storage.set(msg.key, msg.value)
        lastRevision = result.revision
        const info = {
          key: msg.key,
          revision: result.revision,
          ok: result.ok,
          warning: result.warning,
        }
        emit(
          "state-persisted",
          result.ok
            ? `Persisted "${msg.key}" (rev ${result.revision})`
            : `In-memory update "${msg.key}" (rev ${result.revision}) — ${result.warning ?? "write failed"}`,
          info
        )
        options.onStatePersisted?.(info)
        break
      }

      case "sync-ack": {
        for (const [syncId, pending] of pendingSyncs) {
          if (msg.revision < pending.revision) continue
          clearTimeout(pending.timer)
          pendingSyncs.delete(syncId)
          lastRevision = Math.max(lastRevision, pending.revision)
          lastWriteRevision = Math.max(lastWriteRevision, pending.revision)
          pending.resolve({ revision: msg.revision })
        }
        emit("sync-ack", `Received sync-ack (rev ${msg.revision})`, msg)
        break
      }

      case "inspector-select": {
        emit(
          "inspector-select",
          `Inspector selected <${msg.hit.tag}> (${msg.hit.elementId})`,
          msg.hit
        )
        options.onInspectorSelect?.(msg.hit)
        break
      }

      case "inspector-clear": {
        emit("inspector-clear", "Inspector selection cleared")
        options.onInspectorClear?.()
        break
      }
    }
  }

  function handleWindowMessage(
    event: Pick<MessageEvent, "source" | "data">
  ): void {
    const raw = event.data as Record<string, unknown> | null | undefined
    if (
      !raw ||
      typeof raw !== "object" ||
      raw.type !== "preview-boot" ||
      raw.previewId !== previewId
    ) {
      return
    }

    if (lifecycle === "disposed") {
      emit("boot-rejected", "Rejected preview-boot for disposed preview")
      return
    }

    const iframe = resolveIframe()
    if (!iframe?.contentWindow || event.source !== iframe.contentWindow) {
      emit(
        "boot-rejected",
        "Rejected preview-boot: event.source !== iframe.contentWindow"
      )
      return
    }

    if (port) {
      emit(
        "boot-rejected",
        "Rejected duplicate preview-boot after MessageChannel already established"
      )
      return
    }

    emit(
      "boot-received",
      "Verified preview-boot source === iframe.contentWindow"
    )

    const channel = new MessageChannel()
    port = channel.port1
    channel.port1.onmessage = (portEvent: MessageEvent) => {
      handlePortMessage(portEvent.data)
    }
    channel.port1.start()

    iframe.contentWindow.postMessage(
      {
        type: "preview-init-port",
        previewId,
      },
      "*",
      [channel.port2]
    )

    emit(
      "port-transferred",
      "Created MessageChannel and transferred port2 to sandboxed iframe"
    )
  }

  if (windowTarget) {
    windowTarget.addEventListener("message", handleWindowMessage)
  }

  const unsubscribeCrossTab =
    options.autoSyncCrossTab !== false
      ? storage.subscribe((change) => {
          if (change.source !== "cross-tab") {
            return
          }
          if (lifecycle === "active" && !writesFrozen && port && portReady) {
            void syncState().catch(() => {
              // Best-effort cross-tab sync; timeout does not crash host.
            })
          }
        })
      : () => {}

  function getLifecycle(): PreviewLifecycle {
    return lifecycle
  }

  function getSession(): PreviewSessionSnapshot {
    return {
      previewId,
      lifecycle,
      portConnected: port !== null,
      portReady,
      lastRevision,
    }
  }

  function mount(payload: MountPayload): void {
    if (lifecycle === "disposed") {
      throw new Error(`Cannot mount disposed preview "${previewId}"`)
    }
    if (!port || !portReady) {
      pendingMount = payload
      return
    }
    sendMountInternal(payload)
  }

  function syncState(timeoutMs = 4000): Promise<{ revision: number }> {
    if (lifecycle === "disposed" || !port || !portReady) {
      return Promise.reject(
        new Error(`Preview "${previewId}" is not ready for state-sync`)
      )
    }
    const snapshot = storage.getSnapshot()
    const revision = storage.getRevision()
    syncSeq += 1
    const id = syncSeq

    return new Promise<{ revision: number }>((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingSyncs.delete(id)
        reject(
          new Error(
            `Timed out waiting for sync-ack (previewId=${previewId}, rev=${revision})`
          )
        )
      }, timeoutMs)

      pendingSyncs.set(id, {
        id,
        revision,
        resolve,
        reject,
        timer,
      })

      postMessage({
        type: "state-sync",
        previewId,
        snapshot,
        revision,
      })

      emit(
        "state-sync-sent",
        `Sent state-sync (rev ${revision}, keys=${Object.keys(snapshot).join(",") || "none"})`,
        { revision }
      )
    })
  }

  function freezeWrites(): void {
    if (writesFrozen || lifecycle === "disposed") return
    writesFrozen = true
    if (port) postMessage({ type: "set-mode", previewId, mode: "candidate" })
  }

  async function promoteToActive(
    timeoutMs = 4000
  ): Promise<{ revision: number }> {
    if (lifecycle !== "candidate") {
      throw new Error(
        `Cannot promote preview "${previewId}" from lifecycle "${lifecycle}" (expected "candidate")`
      )
    }

    const deadline = performance.now() + timeoutMs
    // A manual storage reload can race the handshake. Only activate a frame
    // that acknowledged a snapshot still current at the time of handoff.
    do {
      const sentRevision = storage.getRevision()
      const ack = await syncState(deadline - performance.now())
      if (getLifecycle() !== "candidate" || !port || writesFrozen) {
        throw new Error(
          `Preview "${previewId}" changed state during promotion handshake`
        )
      }
      if (
        ack.revision >= sentRevision &&
        storage.getRevision() === sentRevision
      ) {
        postMessage({ type: "set-mode", previewId, mode: "active" })
        transitionLifecycle("active")
        return ack
      }
    } while (performance.now() < deadline)
    throw new Error(`Timed out waiting for latest sync-ack for "${previewId}"`)
  }

  function setInspectorEnabled(enabled: boolean): void {
    desiredInspectorEnabled = enabled
    if (!port || !portReady || lifecycle === "disposed") {
      return
    }
    postMessage({
      type: "set-inspector",
      previewId,
      enabled,
    })
  }

  function clearSelection(): void {
    if (!port || !portReady || lifecycle === "disposed") {
      return
    }
    postMessage({
      type: "clear-selection",
      previewId,
    })
  }

  function dispose(): void {
    for (const pending of pendingSyncs.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error(`Preview "${previewId}" disposed`))
    }
    pendingSyncs.clear()
    pendingMount = null

    if (lifecycle !== "disposed") {
      const prevPort = port
      try {
        if (prevPort) {
          prevPort.postMessage({
            type: "dispose",
            previewId,
          } satisfies HostToPreviewMessage)
        }
      } catch {
        // Ignore postMessage errors during disposal.
      }
      const prevLifecycle = lifecycle
      lifecycle = "disposed"
      if (prevPort) {
        prevPort.onmessage = null
        prevPort.close()
      }
      port = null
      portReady = false
      emit("lifecycle-changed", `${prevLifecycle} -> disposed`, {
        from: prevLifecycle,
        to: "disposed",
      })
      options.onLifecycleChange?.("disposed", prevLifecycle)
      emit("disposed", "Disposed preview and closed MessagePort")
    }

    unsubscribeCrossTab()
    if (windowTarget) {
      windowTarget.removeEventListener("message", handleWindowMessage)
    }
    listeners.clear()
  }

  return {
    previewId,
    getLifecycle,
    getSession,
    mount,
    syncState,
    freezeWrites,
    promoteToActive,
    setInspectorEnabled,
    clearSelection,
    dispose,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    handleWindowMessage,
  }
}
