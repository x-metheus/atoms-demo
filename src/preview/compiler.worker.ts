import { parseSync, type OxcError, type Program } from "oxc-parser"
import { transformSync } from "oxc-transform"
import type {
  CompileRequest,
  CompilerWorkerOutbound,
  Diagnostic,
  InstrumentOptions,
  InstrumentResult,
} from "@/types"

interface CompilerWorkerScope {
  onmessage: ((event: MessageEvent<unknown>) => void) | null
  postMessage: (message: CompilerWorkerOutbound) => void
}

type ProgramInstrumenter = (
  program: Program,
  source: string,
  sourceKey: string,
  options?: InstrumentOptions
) => InstrumentResult

// Post-merge hook: replace with `import { instrumentProgram } from "./instrument"`
const instrumentProgram: ProgramInstrumenter = (
  program,
  source,
  sourceKey,
  options
): InstrumentResult => {
  void program
  void sourceKey
  void options
  return {
    code: source,
    elementIndex: [],
    componentIndex: [],
  }
}

function utf8ByteOffsetToUtf16(source: string, targetByteOffset: number): number {
  let bytes = 0
  let utf16Index = 0
  while (utf16Index < source.length && bytes < targetByteOffset) {
    const codePoint = source.codePointAt(utf16Index)
    if (codePoint === undefined) {
      break
    }
    const utf16Len = codePoint > 0xffff ? 2 : 1
    const utf8Len =
      codePoint <= 0x7f
        ? 1
        : codePoint <= 0x7ff
          ? 2
          : codePoint <= 0xffff
            ? 3
            : 4
    bytes += utf8Len
    utf16Index += utf16Len
  }
  return utf16Index
}

function offsetToLineColumn(
  source: string,
  offset: number,
  unit: "utf16" | "utf8"
): { line: number; column: number } {
  const clamped = Math.max(0, offset)
  const utf16Offset =
    unit === "utf8"
      ? utf8ByteOffsetToUtf16(source, clamped)
      : Math.min(clamped, source.length)

  let line = 1
  let lastNewlineIndex = -1
  for (let i = 0; i < utf16Offset; i += 1) {
    if (source.charCodeAt(i) === 10) {
      line += 1
      lastNewlineIndex = i
    }
  }
  return {
    line,
    column: utf16Offset - lastNewlineIndex,
  }
}

function extractLocationFromOxcError(
  error: Pick<OxcError, "codeframe" | "labels">,
  source: string,
  offsetUnit: "utf16" | "utf8"
): { line?: number; column?: number } {
  if (error.codeframe) {
    const match = error.codeframe.match(/\[[^\]\n]+:(\d+):(\d+)\]/)
    if (match) {
      const line = Number.parseInt(match[1], 10)
      const column = Number.parseInt(match[2], 10)
      if (Number.isFinite(line) && line > 0) {
        return {
          line,
          column: Number.isFinite(column) && column > 0 ? column : undefined,
        }
      }
    }
  }

  const firstLabel = error.labels.at(0)
  if (firstLabel && typeof firstLabel.start === "number") {
    return offsetToLineColumn(source, firstLabel.start, offsetUnit)
  }

  return {}
}

function buildCompileDiagnostic(
  code: "JSX_PARSE" | "JSX_TRANSFORM",
  error: Pick<OxcError, "message" | "codeframe" | "labels">,
  source: string,
  offsetUnit: "utf16" | "utf8"
): Diagnostic {
  const location = extractLocationFromOxcError(error, source, offsetUnit)
  return {
    phase: "compile",
    code,
    file: "App.jsx",
    ...(location.line !== undefined ? { line: location.line } : {}),
    ...(location.column !== undefined ? { column: location.column } : {}),
    message: error.message || "JSX compilation error",
  }
}

function isCompileRequest(value: unknown): value is CompileRequest {
  if (!value || typeof value !== "object") {
    return false
  }
  const candidate = value as Record<string, unknown>
  return (
    candidate.type === "compile" &&
    typeof candidate.id === "string" &&
    typeof candidate.source === "string" &&
    typeof candidate.sourceKey === "string"
  )
}

const workerScope = self as unknown as CompilerWorkerScope

workerScope.onmessage = (event: MessageEvent<unknown>) => {
  if (!isCompileRequest(event.data)) {
    return
  }
  const req = event.data

  const startedAt = performance.now()

  try {
    const parsed = parseSync("App.jsx", req.source)
    if (parsed.errors.length > 0) {
      const firstError = parsed.errors[0]
      const diagnostic = buildCompileDiagnostic(
        "JSX_PARSE",
        firstError,
        req.source,
        "utf16"
      )
      workerScope.postMessage({
        type: "compiler:error",
        id: req.id,
        kind: "code",
        diagnostic,
        message: diagnostic.message,
        previewId: req.previewId,
        candidateRef: req.candidateRef,
      })
      return
    }

    const instrumented = instrumentProgram(
      parsed.program,
      req.source,
      req.sourceKey,
      { includeComponents: req.includeComponents }
    )

    const output = transformSync("App.jsx", instrumented.code, {
      jsx: { runtime: "classic" },
      target: "es2020",
      sourcemap: true,
    })

    if (output.errors.length > 0) {
      const firstError = output.errors[0]
      const diagnostic = buildCompileDiagnostic(
        "JSX_TRANSFORM",
        firstError,
        instrumented.code,
        "utf8"
      )
      workerScope.postMessage({
        type: "compiler:error",
        id: req.id,
        kind: "code",
        diagnostic,
        message: diagnostic.message,
        previewId: req.previewId,
        candidateRef: req.candidateRef,
      })
      return
    }

    const durationMs = Math.round((performance.now() - startedAt) * 100) / 100

    workerScope.postMessage({
      type: "compiler:result",
      id: req.id,
      js: output.code,
      map: output.map ?? null,
      elementIndex: instrumented.elementIndex,
      componentIndex: instrumented.componentIndex,
      durationMs,
      previewId: req.previewId,
      candidateRef: req.candidateRef,
    })
  } catch (error) {
    workerScope.postMessage({
      type: "compiler:error",
      id: req.id,
      kind: "infra",
      message: error instanceof Error ? error.message : String(error),
      previewId: req.previewId,
      candidateRef: req.candidateRef,
    })
  }
}

workerScope.postMessage({
  type: "compiler:ready",
  readyMs: Math.round(performance.now() * 100) / 100,
})
