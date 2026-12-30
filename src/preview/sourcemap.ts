export type SourceMapV3 = {
  version?: number
  mappings?: string
  sources?: string[]
  names?: string[]
}

export type MappedSourceLocation = {
  /** 1-based line in original un-instrumented App.jsx */
  line: number
  /** 1-based column in original App.jsx, omitted when shifted or unreliable */
  column?: number
}

const BASE64_CHARS =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
const BASE64_LOOKUP = new Int16Array(128).fill(-1)
for (let i = 0; i < BASE64_CHARS.length; i += 1) {
  BASE64_LOOKUP[BASE64_CHARS.charCodeAt(i)] = i
}

type DecodedSegment = {
  genCol: number
  srcLine: number
  srcCol: number
}

function decodeVlqValue(
  mappings: string,
  startIndex: number
): { value: number; nextIndex: number } | null {
  let result = 0
  let shift = 0
  let index = startIndex

  while (index < mappings.length) {
    const code = mappings.charCodeAt(index)
    if (code >= 128) {
      return null
    }
    const digit = BASE64_LOOKUP[code]
    if (digit === -1) {
      return null
    }
    index += 1
    const continuation = (digit & 32) !== 0
    result += (digit & 31) << shift
    shift += 5
    if (!continuation) {
      const isNegative = (result & 1) === 1
      const magnitude = result >> 1
      return {
        value: isNegative ? -magnitude : magnitude,
        nextIndex: index,
      }
    }
  }
  return null
}

function parseSourceMapLines(mappings: string): DecodedSegment[][] {
  const lines: DecodedSegment[][] = [[]]
  let currentLine = lines[0]
  let genCol = 0
  let srcIndex = 0
  let srcLine = 0
  let srcCol = 0
  let nameIndex = 0
  let i = 0

  while (i < mappings.length) {
    const ch = mappings.charCodeAt(i)
    if (ch === 59) {
      // ';'
      currentLine = []
      lines.push(currentLine)
      genCol = 0
      i += 1
      continue
    }
    if (ch === 44) {
      // ','
      i += 1
      continue
    }

    const first = decodeVlqValue(mappings, i)
    if (!first) {
      break
    }
    genCol += first.value
    i = first.nextIndex

    // Segment may have only 1 field (generated column without original mapping)
    if (
      i >= mappings.length ||
      mappings.charCodeAt(i) === 44 ||
      mappings.charCodeAt(i) === 59
    ) {
      continue
    }

    const second = decodeVlqValue(mappings, i)
    if (!second) {
      break
    }
    srcIndex += second.value
    i = second.nextIndex

    const third = decodeVlqValue(mappings, i)
    if (!third) {
      break
    }
    srcLine += third.value
    i = third.nextIndex

    const fourth = decodeVlqValue(mappings, i)
    if (!fourth) {
      break
    }
    srcCol += fourth.value
    i = fourth.nextIndex

    // Optional 5th field: name index
    if (
      i < mappings.length &&
      mappings.charCodeAt(i) !== 44 &&
      mappings.charCodeAt(i) !== 59
    ) {
      const fifth = decodeVlqValue(mappings, i)
      if (fifth) {
        nameIndex += fifth.value
        i = fifth.nextIndex
      }
    }

    // Only accept segments referencing source 0 (App.jsx)
    if (srcIndex === 0) {
      currentLine.push({ genCol, srcLine, srcCol })
    }
  }

  void nameIndex
  return lines
}

const DATA_NODE_ATTR_RE = / data-node="[^"]*"/g

/**
 * Reverses inline ` data-node="..."` column shifts on a single line.
 * Returns null if the instrumented column falls inside an injected attribute
 * or if the stripped instrumented line does not match the original line.
 */
function adjustInstrumentedColumn(
  instrumentedLine: string,
  originalLine: string,
  oneBasedInstrumentedCol: number
): number | null {
  if (instrumentedLine === originalLine) {
    return oneBasedInstrumentedCol
  }

  const zeroBasedCol = oneBasedInstrumentedCol - 1
  if (zeroBasedCol < 0 || zeroBasedCol > instrumentedLine.length) {
    return null
  }

  let removedBefore = 0
  let rebuilt = ""
  let cursor = 0

  DATA_NODE_ATTR_RE.lastIndex = 0
  for (
    let match = DATA_NODE_ATTR_RE.exec(instrumentedLine);
    match !== null;
    match = DATA_NODE_ATTR_RE.exec(instrumentedLine)
  ) {
    const start = match.index
    const end = start + match[0].length
    rebuilt += instrumentedLine.slice(cursor, start)
    cursor = end

    if (zeroBasedCol > start && zeroBasedCol < end) {
      return null
    }
    if (end <= zeroBasedCol) {
      removedBefore += match[0].length
    }
  }
  rebuilt += instrumentedLine.slice(cursor)

  if (rebuilt !== originalLine) {
    return null
  }

  const adjusted = oneBasedInstrumentedCol - removedBefore
  return adjusted >= 1 && adjusted <= originalLine.length + 1 ? adjusted : null
}

/**
 * Maps a compiled JS 1-based location (already adjusted for WRAPPER_LINE_OFFSET
 * by runtime.ts — NEVER subtract WRAPPER_LINE_OFFSET again here) back to the
 * original un-instrumented App.jsx 1-based line (and column when reliable).
 */
export function mapCompiledLocationToOriginal(
  rawMap: unknown,
  compiledLine: number | undefined,
  compiledColumn: number | undefined,
  instrumentedCode?: string,
  originalCode?: string
): MappedSourceLocation | null {
  if (
    typeof compiledLine !== "number" ||
    !Number.isInteger(compiledLine) ||
    compiledLine < 1
  ) {
    return null
  }

  const map =
    rawMap && typeof rawMap === "object" ? (rawMap as SourceMapV3) : null
  if (!map || typeof map.mappings !== "string" || map.mappings.length === 0) {
    return null
  }

  const lines = parseSourceMapLines(map.mappings)
  const targetLineSegments = lines[compiledLine - 1]
  if (!targetLineSegments || targetLineSegments.length === 0) {
    return null
  }

  const zeroBasedGenCol =
    typeof compiledColumn === "number" &&
    Number.isInteger(compiledColumn) &&
    compiledColumn >= 1
      ? compiledColumn - 1
      : 0

  let best = targetLineSegments[0]
  for (const seg of targetLineSegments) {
    if (seg.genCol <= zeroBasedGenCol) {
      best = seg
    } else {
      break
    }
  }

  const oneBasedLine = best.srcLine + 1
  const oneBasedInstrumentedCol = best.srcCol + 1

  if (oneBasedLine < 1) {
    return null
  }

  if (
    typeof originalCode === "string" &&
    typeof instrumentedCode === "string"
  ) {
    const origLines = originalCode.split(/\r?\n/)
    const instLines = instrumentedCode.split(/\r?\n/)
    if (oneBasedLine > origLines.length) {
      return null
    }
    const origLine = origLines[oneBasedLine - 1]
    const instLine = instLines[oneBasedLine - 1]
    if (typeof origLine === "string" && typeof instLine === "string") {
      const adjustedCol =
        compiledColumn !== undefined
          ? adjustInstrumentedColumn(
              instLine,
              origLine,
              oneBasedInstrumentedCol
            )
          : null
      return adjustedCol !== null
        ? { line: oneBasedLine, column: adjustedCol }
        : { line: oneBasedLine }
    }
  }

  // Without original vs instrumented comparison, omit column if unreliable
  return { line: oneBasedLine }
}
