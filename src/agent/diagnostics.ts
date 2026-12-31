import { parseSync, Visitor } from "oxc-parser"
import { z } from "zod"
import { buildCandidateFiles } from "../editor/candidate.ts"
import type { StagedProposal } from "../types/project.ts"
import type { AppFiles, Diagnostic } from "../types/protocol.ts"

const MAX_DIAGNOSTIC_MESSAGE_LENGTH = 240
const location = {
  file: z.literal("App.jsx"),
  message: z.string(),
  line: z.int().positive().optional(),
  column: z.int().positive().optional(),
}
export const diagnosticSchema = z.discriminatedUnion("phase", [
  z.strictObject({
    ...location,
    phase: z.literal("compile"),
    code: z.enum(["JSX_PARSE", "JSX_TRANSFORM"]),
  }),
  z.strictObject({
    ...location,
    phase: z.literal("mount"),
    code: z.literal("RENDER_ERROR"),
  }),
])

export function sanitizeDiagnostic(diagnostic: Diagnostic): Diagnostic {
  const { phase, code, line, column } = diagnostic
  return {
    phase,
    code,
    file: "App.jsx",
    message: diagnostic.message
      .replace(/\p{Cc}/gu, "")
      .trim()
      .slice(0, MAX_DIAGNOSTIC_MESSAGE_LENGTH),
    ...(line && Number.isSafeInteger(line) && line >= 1 ? { line } : {}),
    ...(column && Number.isSafeInteger(column) && column >= 1
      ? { column }
      : {}),
  }
}

function renderErrorMessage(message: string, candidateJsx: string) {
  const reference =
    /^ReferenceError\s*·\s*未定义的标识符(?:\s+([$_\p{ID_Start}][$_\p{ID_Continue}]{0,79}))?$/u.exec(
      message
    ) ??
    /^(?:ReferenceError[:： ]+)?([$_\p{ID_Start}][$_\p{ID_Continue}]{0,79})\s+is not defined\b/u.exec(
      message
    ) ??
    /^(?:ReferenceError[:： ]+)?Can't find variable:\s*([$_\p{ID_Start}][$_\p{ID_Continue}]{0,79})\b/u.exec(
      message
    )
  if (reference) {
    const label = "ReferenceError · 未定义的标识符"
    const identifier = reference[1]
    if (!identifier) return label
    let found = false
    const { program } = parseSync("App.jsx", candidateJsx)
    new Visitor({
      Identifier(node) {
        if (node.name === identifier) found = true
      },
      JSXIdentifier(node) {
        if (node.name === identifier) found = true
      },
    }).visit(program)
    return found ? `${label} ${identifier}` : label
  }
  const name =
    /^(TypeError|RangeError|SyntaxError|URIError|SecurityError)\b/u.exec(
      message
    )?.[1]
  if (name === "TypeError") return "TypeError · 首次渲染时发生类型错误"
  return name ? `${name} · 首次渲染时发生错误` : "首次渲染失败"
}

export function validateAndSanitizeDiagnostic(
  raw: unknown,
  candidateJsx: string
) {
  const parsed = diagnosticSchema.safeParse(raw)
  if (!parsed.success) return { codeRelated: false, diagnostic: null } as const
  const diagnostic = sanitizeDiagnostic(parsed.data)
  const { code, line, column } = diagnostic
  const label =
    code === "JSX_PARSE"
      ? "JSX 解析失败"
      : code === "JSX_TRANSFORM"
        ? "JSX 转换失败"
        : renderErrorMessage(diagnostic.message, candidateJsx)
  const position = line ? ` · App.jsx ${line}${column ? `:${column}` : ""}` : ""
  return {
    codeRelated: true,
    diagnostic: { ...diagnostic, message: label + position },
  } as const
}

function inReplacement(
  source: string,
  start: number,
  length: number,
  diagnostic: Diagnostic
): boolean {
  const { line, column } = diagnostic
  if (!line) return false
  const rows = source.split(/\r\n|[\n\r\u2028\u2029]/u)
  const row = rows[line - 1]
  if (row === undefined) return false
  // JS string offsets, including both code units of each CRLF and surrogate pair.
  const lineStart = source.slice(0, start).split(/\r\n|[\n\r\u2028\u2029]/u)
  const firstLine = lineStart.length
  const replacement = source
    .slice(start, start + length)
    .split(/\r\n|[\n\r\u2028\u2029]/u)
  const lastLine = firstLine + replacement.length - 1
  if (line < firstLine || line > lastLine) return false
  if (line > firstLine && line < lastLine) return true
  if (!column || column > row.length) return false
  const startColumn = lineStart[firstLine - 1].length + 1
  const endColumn =
    firstLine === lastLine
      ? startColumn + length
      : replacement[replacement.length - 1].length + 1
  return (
    (line !== firstLine || column >= startColumn) &&
    (line !== lastLine || column < endColumn)
  )
}

export function evaluateRepairEligibility(
  raw: unknown,
  proposal: StagedProposal,
  baseFiles: AppFiles | null
) {
  // A syntax error in an app proposal is precisely what the repair path must accept.
  const jsx =
    proposal.kind === "app"
      ? proposal.files["App.jsx"]
      : buildCandidateFiles(baseFiles, proposal.target.baseVersionId, proposal)[
          "App.jsx"
        ]
  const result = validateAndSanitizeDiagnostic(raw, jsx)
  const withinScope =
    result.codeRelated &&
    (proposal.kind === "app" ||
      inReplacement(
        jsx,
        proposal.target.start,
        proposal.replacementSource.length,
        result.diagnostic
      ))
  return { ...result, withinScope }
}
