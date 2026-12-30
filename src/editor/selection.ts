import type { ElementMapping, ElementSelection, Selection } from "@/types"

const MAX_LABEL_TEXT_LENGTH = 24

export function buildElementSelection(
  mapping: ElementMapping,
  source: string,
  scope: "single" | "all-matching"
): ElementSelection {
  if (
    !Number.isSafeInteger(mapping.start) ||
    !Number.isSafeInteger(mapping.end) ||
    mapping.start < 0 ||
    mapping.end > source.length ||
    mapping.start >= mapping.end
  ) {
    throw new RangeError(
      `Invalid element mapping bounds [${mapping.start}, ${mapping.end}) for source length ${source.length}`
    )
  }

  return {
    kind: "element",
    sourceKey: mapping.sourceKey,
    elementId: mapping.id,
    start: mapping.start,
    end: mapping.end,
    originalSource: source.slice(mapping.start, mapping.end),
    scope,
  }
}

export function requiresAllMatchingConfirmation(
  mapping: ElementMapping,
  domMatches: number
): boolean {
  return Boolean(mapping.repeatedContext) || domMatches > 1
}

export function formatSelectionLabel(
  mapping: ElementMapping,
  visibleText?: string
): string {
  const base = mapping.componentName
    ? `${mapping.componentName} › ${mapping.tag}`
    : mapping.tag

  if (typeof visibleText !== "string") {
    return base
  }

  const normalized = visibleText.replace(/\s+/g, " ").trim()
  if (normalized.length === 0) {
    return base
  }

  const display =
    normalized.length > MAX_LABEL_TEXT_LENGTH
      ? `${normalized.slice(0, MAX_LABEL_TEXT_LENGTH - 1)}…`
      : normalized

  return `${base} · ${display}`
}

export function isSelectionStale(
  selection: Selection,
  currentVersionId: string | null
): boolean {
  return currentVersionId === null || selection.sourceKey !== currentVersionId
}
