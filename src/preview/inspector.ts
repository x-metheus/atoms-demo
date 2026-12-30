import type { InspectorHit, InspectorRect } from "@/types"

const OVERLAY_ATTR = "data-atoms-inspector-overlay"
const HIGHLIGHT_COLOR = "#06b6d4"
const MAX_HIT_TEXT_LENGTH = 60

export type InspectorControllerOptions = {
  onSelect: (hit: InspectorHit) => void
  onClear: () => void
}

export type InspectorController = {
  enable: () => void
  disable: () => void
  clearSelection: () => void
  dispose: () => void
  isEnabled: () => boolean
}

function toElement(target: EventTarget | null): Element | null {
  if (!target || typeof target !== "object") {
    return null
  }
  const maybeNode = target as {
    nodeType?: number
    parentElement?: Element | null
    closest?: (selector: string) => Element | null
  }
  if (typeof maybeNode.closest === "function") {
    return target as Element
  }
  if (maybeNode.nodeType === 3 && maybeNode.parentElement) {
    return maybeNode.parentElement
  }
  return null
}

function escapeAttributeValue(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(value)
  }
  return value.replace(/["\\]/g, "\\$&")
}

function extractVisibleText(element: Element): string {
  const raw: unknown = element.textContent
  const text = typeof raw === "string" ? raw : ""
  return text.replace(/\s+/g, " ").trim().slice(0, MAX_HIT_TEXT_LENGTH)
}

function toInspectorRect(rect: DOMRect): InspectorRect {
  return {
    top: rect.top,
    left: rect.left,
    width: rect.width,
    height: rect.height,
  }
}

export function resolveInspectableElement(
  target: EventTarget | null
): Element | null {
  const el = toElement(target)
  if (!el) {
    return null
  }
  if (el.closest(`[${OVERLAY_ATTR}]`)) {
    return null
  }
  const interactive = el.closest("button[data-node], a[data-node]")
  if (interactive) {
    return interactive
  }
  return el.closest("[data-node]")
}

type HighlightOverlay = {
  box: HTMLDivElement
  label: HTMLDivElement
}

function createHighlightElements(isSelected: boolean): HighlightOverlay {
  const box = document.createElement("div")
  box.style.position = "fixed"
  box.style.pointerEvents = "none"
  box.style.boxSizing = "border-box"
  box.style.display = "none"
  box.style.borderRadius = "4px"
  box.style.border = isSelected
    ? `2px solid ${HIGHLIGHT_COLOR}`
    : `1.5px solid ${HIGHLIGHT_COLOR}`
  box.style.backgroundColor = isSelected
    ? "rgba(6, 182, 212, 0.12)"
    : "rgba(6, 182, 212, 0.07)"
  box.style.transition = "none"

  const label = document.createElement("div")
  label.style.position = "absolute"
  label.style.left = "-1px"
  label.style.backgroundColor = HIGHLIGHT_COLOR
  label.style.color = "#ffffff"
  label.style.fontFamily =
    'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace'
  label.style.fontSize = "11px"
  label.style.fontWeight = "600"
  label.style.lineHeight = "1.2"
  label.style.padding = "2px 6px"
  label.style.borderRadius = "4px"
  label.style.whiteSpace = "nowrap"
  label.style.maxWidth = "220px"
  label.style.overflow = "hidden"
  label.style.textOverflow = "ellipsis"
  label.style.pointerEvents = "none"
  label.style.boxShadow = "0 1px 3px rgba(0, 0, 0, 0.2)"

  box.appendChild(label)
  return { box, label }
}

function updateHighlightOverlay(
  overlay: HighlightOverlay,
  element: Element | null
): void {
  if (!element || !element.isConnected) {
    overlay.box.style.display = "none"
    return
  }
  const rect = element.getBoundingClientRect()
  if (rect.width <= 0 && rect.height <= 0) {
    overlay.box.style.display = "none"
    return
  }

  overlay.box.style.display = "block"
  overlay.box.style.top = `${rect.top}px`
  overlay.box.style.left = `${rect.left}px`
  overlay.box.style.width = `${rect.width}px`
  overlay.box.style.height = `${rect.height}px`

  const tag = element.tagName.toLowerCase()
  const previewText = extractVisibleText(element).slice(0, 20)
  overlay.label.textContent = previewText ? `${tag} · ${previewText}` : tag

  if (rect.top < 24) {
    overlay.label.style.top = "2px"
    overlay.label.style.bottom = "auto"
  } else {
    overlay.label.style.top = "auto"
    overlay.label.style.bottom = "calc(100% + 4px)"
  }
}

export function createInspectorController(
  options: InspectorControllerOptions
): InspectorController {
  let enabled = false
  let disposed = false
  let overlayRoot: HTMLDivElement | null = null
  let hoverOverlay: HighlightOverlay | null = null
  let selectedOverlay: HighlightOverlay | null = null
  let hoveredElement: Element | null = null
  let selectedElement: Element | null = null
  let previousCursor: string | null = null

  function ensureOverlay(): void {
    if (overlayRoot !== null) {
      return
    }
    const container = document.createElement("div")
    container.setAttribute(OVERLAY_ATTR, "true")
    container.style.position = "fixed"
    container.style.inset = "0"
    container.style.pointerEvents = "none"
    container.style.zIndex = "2147483647"

    hoverOverlay = createHighlightElements(false)
    selectedOverlay = createHighlightElements(true)
    container.appendChild(hoverOverlay.box)
    container.appendChild(selectedOverlay.box)

    const mountTarget =
      document.querySelector("body") ?? document.documentElement
    mountTarget.appendChild(container)
    overlayRoot = container
  }

  function removeOverlay(): void {
    if (overlayRoot !== null) {
      overlayRoot.remove()
      overlayRoot = null
    }
    hoverOverlay = null
    selectedOverlay = null
  }

  function refreshOverlays(): void {
    if (selectedOverlay !== null) {
      updateHighlightOverlay(selectedOverlay, selectedElement)
    }
    if (hoverOverlay !== null) {
      const target =
        hoveredElement !== null && hoveredElement !== selectedElement
          ? hoveredElement
          : null
      updateHighlightOverlay(hoverOverlay, target)
    }
  }

  function blockEvent(event: Event): void {
    event.preventDefault()
    event.stopPropagation()
    event.stopImmediatePropagation()
  }

  function handlePointerMove(event: Event): void {
    if (!enabled) {
      return
    }
    hoveredElement = resolveInspectableElement(event.target)
    refreshOverlays()
  }

  function handlePointerDown(event: Event): void {
    if (!enabled) {
      return
    }
    blockEvent(event)
  }

  function handleClick(event: Event): void {
    if (!enabled) {
      return
    }
    blockEvent(event)

    const element = resolveInspectableElement(event.target)
    if (!element) {
      return
    }

    const elementId = element.getAttribute("data-node")
    if (!elementId) {
      return
    }

    selectedElement = element
    refreshOverlays()

    const escapedId = escapeAttributeValue(elementId)
    const matches = document.querySelectorAll(
      `[data-node="${escapedId}"]`
    ).length

    const hit: InspectorHit = {
      elementId,
      tag: element.tagName.toLowerCase(),
      text: extractVisibleText(element),
      rect: toInspectorRect(element.getBoundingClientRect()),
      matches,
    }
    options.onSelect(hit)
  }

  function handleKeyDown(event: Event): void {
    if (!enabled) {
      return
    }
    const keyboardEvent = event as KeyboardEvent
    if (keyboardEvent.key === "Escape") {
      blockEvent(event)
      clearSelection()
      options.onClear()
    }
  }

  function handleViewportChange(): void {
    if (!enabled) {
      return
    }
    refreshOverlays()
  }

  function clearSelection(): void {
    selectedElement = null
    hoveredElement = null
    refreshOverlays()
  }

  function enable(): void {
    if (disposed || enabled) {
      return
    }
    enabled = true
    ensureOverlay()
    previousCursor = document.documentElement.style.cursor
    document.documentElement.style.cursor = "crosshair"

    document.addEventListener("pointermove", handlePointerMove, true)
    document.addEventListener("pointerdown", handlePointerDown, true)
    document.addEventListener("click", handleClick, true)
    document.addEventListener("keydown", handleKeyDown, true)
    document.addEventListener("scroll", handleViewportChange, true)
    window.addEventListener("resize", handleViewportChange, true)
  }

  function disable(): void {
    if (!enabled) {
      return
    }
    enabled = false

    document.removeEventListener("pointermove", handlePointerMove, true)
    document.removeEventListener("pointerdown", handlePointerDown, true)
    document.removeEventListener("click", handleClick, true)
    document.removeEventListener("keydown", handleKeyDown, true)
    document.removeEventListener("scroll", handleViewportChange, true)
    window.removeEventListener("resize", handleViewportChange, true)

    if (previousCursor !== null) {
      document.documentElement.style.cursor = previousCursor
      previousCursor = null
    }

    hoveredElement = null
    selectedElement = null
    removeOverlay()
  }

  function dispose(): void {
    if (disposed) {
      return
    }
    disable()
    disposed = true
  }

  function isEnabled(): boolean {
    return enabled
  }

  return {
    enable,
    disable,
    clearSelection,
    dispose,
    isEnabled,
  }
}
