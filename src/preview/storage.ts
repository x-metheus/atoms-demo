import type { AppStateSnapshot } from "@/types"

export const STORAGE_UNSAVED_WARNING = "本次操作尚未保存"

export interface StorageLike {
  readonly length: number
  key: (index: number) => string | null
  getItem: (key: string) => string | null
  setItem: (key: string, value: string) => void
  removeItem: (key: string) => void
}

export interface StorageWriteResult {
  ok: boolean
  revision: number
  warning: string | null
  error?: string
}

export interface StorageChangeEvent {
  source: "local" | "cross-tab"
  changedKey: string | null
  snapshot: AppStateSnapshot
  revision: number
  warning: string | null
}

export interface AppStateStorageOptions {
  visitorScope: string
  projectId: string
  storage?: StorageLike | null
}

export interface CrossTabListenerOptions {
  deferExternalReload?: boolean
  onExternalChange?: (changedKey: string | null) => void
}

export interface AppStateStorage {
  readonly visitorScope: string
  readonly projectId: string
  getPrefix: () => string
  makeKey: (key: string) => string
  getRevision: () => number
  getWarning: () => string | null
  isPersistentAvailable: () => boolean
  get: (key: string) => unknown
  getSnapshot: () => AppStateSnapshot
  set: (key: string, value: unknown) => StorageWriteResult
  remove: (key: string) => StorageWriteResult
  clear: () => StorageWriteResult
  reloadFromStorage: (
    changedKey?: string | null,
    source?: "local" | "cross-tab"
  ) => AppStateSnapshot
  subscribe: (listener: (event: StorageChangeEvent) => void) => () => void
  attachCrossTabListener: (
    target?: Window,
    options?: CrossTabListenerOptions
  ) => () => void
}

function safeClone<T>(value: T): T {
  if (value === undefined || value === null || typeof value !== "object") {
    return value
  }
  try {
    return JSON.parse(JSON.stringify(value)) as T
  } catch {
    return value
  }
}

function resolveDefaultStorage(): StorageLike | null {
  if (typeof window === "undefined") {
    return null
  }
  try {
    return window.localStorage
  } catch {
    return null
  }
}

function sanitizeSegment(segment: string, label: string): string {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(segment)) {
    throw new Error(`Invalid ${label}: "${segment}"`)
  }
  return segment
}

export function formatAppStateKey(
  visitorScope: string,
  projectId: string,
  key: string
): string {
  const safeVisitor = sanitizeSegment(visitorScope, "visitorScope")
  const safeProject = sanitizeSegment(projectId, "projectId")
  return `app-state:${safeVisitor}:${safeProject}:${key}`
}

export function createAppStateStorage(
  options: AppStateStorageOptions
): AppStateStorage {
  const visitorScope = sanitizeSegment(options.visitorScope, "visitorScope")
  const projectId = sanitizeSegment(options.projectId, "projectId")
  const prefix = `app-state:${visitorScope}:${projectId}:`
  const backingStorage =
    options.storage !== undefined ? options.storage : resolveDefaultStorage()

  const memory = new Map<string, unknown>()
  const listeners = new Set<(event: StorageChangeEvent) => void>()

  let revision = 1
  let warning: string | null = backingStorage ? null : STORAGE_UNSAVED_WARNING
  let persistentAvailable = Boolean(backingStorage)

  function makeKey(key: string): string {
    return `${prefix}${key}`
  }

  function hydrateFromBacking(): void {
    if (!backingStorage) {
      persistentAvailable = false
      return
    }
    try {
      const nextEntries = new Map<string, unknown>()
      const len = backingStorage.length
      for (let i = 0; i < len; i += 1) {
        const fullKey = backingStorage.key(i)
        if (!fullKey?.startsWith(prefix)) {
          continue
        }
        const shortKey = fullKey.slice(prefix.length)
        if (!shortKey) {
          continue
        }
        const raw = backingStorage.getItem(fullKey)
        if (raw === null) {
          continue
        }
        try {
          nextEntries.set(shortKey, JSON.parse(raw))
        } catch {
          // Ignore malformed JSON values rather than crashing preview boot.
        }
      }
      memory.clear()
      for (const [k, v] of nextEntries.entries()) {
        memory.set(k, v)
      }
      persistentAvailable = true
    } catch {
      persistentAvailable = false
      warning = STORAGE_UNSAVED_WARNING
    }
  }

  hydrateFromBacking()

  function getSnapshot(): AppStateSnapshot {
    const out: AppStateSnapshot = {}
    for (const [k, v] of memory.entries()) {
      out[k] = safeClone(v)
    }
    return out
  }

  function notify(source: "local" | "cross-tab", changedKey: string | null) {
    const event: StorageChangeEvent = {
      source,
      changedKey,
      snapshot: getSnapshot(),
      revision,
      warning,
    }
    for (const listener of listeners) {
      listener(event)
    }
  }

  function set(key: string, value: unknown): StorageWriteResult {
    if (typeof key !== "string" || key.length === 0) {
      return {
        ok: false,
        revision,
        warning,
        error: "Storage key must be a non-empty string",
      }
    }

    const cloned = safeClone(value)
    if (cloned === undefined) {
      memory.delete(key)
    } else {
      memory.set(key, cloned)
    }
    revision += 1

    if (!backingStorage) {
      persistentAvailable = false
      warning = STORAGE_UNSAVED_WARNING
      notify("local", key)
      return {
        ok: false,
        revision,
        warning,
        error: "Storage backend unavailable",
      }
    }

    try {
      if (cloned === undefined) {
        backingStorage.removeItem(makeKey(key))
      } else {
        const serialized = JSON.stringify(cloned)
        backingStorage.setItem(makeKey(key), serialized)
      }
      persistentAvailable = true
      warning = null
      notify("local", key)
      return { ok: true, revision, warning: null }
    } catch (err) {
      persistentAvailable = false
      warning = STORAGE_UNSAVED_WARNING
      const message = err instanceof Error ? err.message : String(err)
      notify("local", key)
      return {
        ok: false,
        revision,
        warning,
        error: message,
      }
    }
  }

  function remove(key: string): StorageWriteResult {
    memory.delete(key)
    revision += 1

    if (!backingStorage) {
      persistentAvailable = false
      warning = STORAGE_UNSAVED_WARNING
      notify("local", key)
      return {
        ok: false,
        revision,
        warning,
        error: "Storage backend unavailable",
      }
    }

    try {
      backingStorage.removeItem(makeKey(key))
      persistentAvailable = true
      warning = null
      notify("local", key)
      return { ok: true, revision, warning: null }
    } catch (err) {
      persistentAvailable = false
      warning = STORAGE_UNSAVED_WARNING
      const message = err instanceof Error ? err.message : String(err)
      notify("local", key)
      return { ok: false, revision, warning, error: message }
    }
  }

  function clear(): StorageWriteResult {
    memory.clear()
    revision += 1

    if (!backingStorage) {
      persistentAvailable = false
      warning = STORAGE_UNSAVED_WARNING
      notify("local", null)
      return {
        ok: false,
        revision,
        warning,
        error: "Storage backend unavailable",
      }
    }

    try {
      const keysToRemove: string[] = []
      for (let i = 0; i < backingStorage.length; i += 1) {
        const k = backingStorage.key(i)
        if (k?.startsWith(prefix)) {
          keysToRemove.push(k)
        }
      }
      for (const k of keysToRemove) {
        backingStorage.removeItem(k)
      }
      persistentAvailable = true
      warning = null
      notify("local", null)
      return { ok: true, revision, warning: null }
    } catch (err) {
      persistentAvailable = false
      warning = STORAGE_UNSAVED_WARNING
      const message = err instanceof Error ? err.message : String(err)
      notify("local", null)
      return { ok: false, revision, warning, error: message }
    }
  }

  function reloadFromStorage(
    changedKey: string | null = null,
    source: "local" | "cross-tab" = "cross-tab"
  ): AppStateSnapshot {
    hydrateFromBacking()
    revision += 1
    notify(source, changedKey)
    return getSnapshot()
  }

  function attachCrossTabListener(
    target?: Window,
    { deferExternalReload, onExternalChange }: CrossTabListenerOptions = {}
  ): () => void {
    const win = target ?? (typeof window !== "undefined" ? window : undefined)
    if (!win) {
      return () => {}
    }
    const handleStorage = (event: StorageEvent) => {
      if (
        (event.storageArea && event.storageArea !== backingStorage) ||
        (event.key !== null && !event.key.startsWith(prefix))
      ) {
        return
      }
      const shortKey =
        event.key === null ? null : event.key.slice(prefix.length)
      onExternalChange?.(shortKey)
      if (!deferExternalReload) {
        reloadFromStorage(shortKey, "cross-tab")
      }
    }
    win.addEventListener("storage", handleStorage)
    return () => {
      win.removeEventListener("storage", handleStorage)
    }
  }

  return {
    visitorScope,
    projectId,
    getPrefix: () => prefix,
    makeKey,
    getRevision: () => revision,
    getWarning: () => warning,
    isPersistentAvailable: () => persistentAvailable,
    get: (key: string) => safeClone(memory.get(key)),
    getSnapshot,
    set,
    remove,
    clear,
    reloadFromStorage,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    attachCrossTabListener,
  }
}
