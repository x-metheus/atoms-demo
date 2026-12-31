import { Buffer } from "node:buffer"
import { randomUUID } from "node:crypto"
import { tool } from "ai"
import { z } from "zod"
import {
  validateAppFileSizes,
  verifyAndApplyComponentPatch,
  verifyAndApplyElementPatch,
} from "../editor/validation.ts"
import {
  offsetToLineColumn,
  parseAndInstrument,
} from "../preview/instrument.ts"
import type {
  PublicMessagePart,
  ServerExecutionRecord,
  StagedProposal,
  VersionSnapshot,
} from "../types/project.ts"
import type { Selection } from "../types/protocol.ts"
import { ContextLimitError } from "./context.ts"
import {
  type AgentTool,
  computeActiveTools,
  type ToolPolicy,
} from "./policy.ts"

const noArgs = z.strictObject({})
const summary = z.string().trim().min(1).max(240)
const source = z
  .string()
  .refine((text) => text.trim().length > 0 && !text.includes("\0"))
const text = z.string().trim().min(1).max(1000)
const change = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("style"),
    styles: z.strictObject({
      backgroundColor: z.string().optional(),
      color: z.string().optional(),
      borderRadius: z.number().optional(),
      fontSize: z.number().optional(),
    }),
    prefixIcon: z.literal("plus").optional(),
    text: text.optional(),
  }),
  z.strictObject({ type: z.literal("text"), text }),
])

export class InvalidToolBatchError extends Error {
  constructor() {
    super("工具参数无效、超出权限或包含重复操作，请重新描述需求。")
  }
}

export type ToolPart = Extract<PublicMessagePart, { type: "data-tool" }>
type Call = {
  toolName: string
  toolCallId: string
  invalid?: boolean
  providerExecuted?: boolean
}
type SessionInput = {
  baseVersion: VersionSnapshot | null
  selection?: Selection
  policy: ToolPolicy
  calledReads: Set<string>
  availableToolBytes: number
  onRunning: (part: ToolPart) => void
}

// This read has no model-supplied arguments and is never in the SDK tool set.
export function getDiagnostics(
  execution: ServerExecutionRecord,
  policy: ToolPolicy,
  calledReads: Set<string>,
  send: (part: ToolPart) => void
) {
  if (
    !execution.diagnostic ||
    !execution.failedProposal ||
    execution.failedProposal.kind !== execution.targetKind ||
    !computeActiveTools(policy, calledReads, true).includes("getDiagnostics")
  )
    throw new InvalidToolBatchError()
  calledReads.add("getDiagnostics")
  const data = { toolName: "getDiagnostics", toolCallId: randomUUID() }
  send({ type: "data-tool", data: { ...data, state: "running" } })
  const part: ToolPart = { type: "data-tool", data: { ...data, state: "done" } }
  send(part)
  return {
    part,
    diagnostic: execution.diagnostic,
    failedProposal: execution.failedProposal,
  }
}

function checkSize(jsx: string, css: string) {
  if (!validateAppFileSizes({ "App.jsx": jsx, "styles.css": css }).ok)
    throw new InvalidToolBatchError()
}

export function createToolSession({
  baseVersion,
  selection,
  policy,
  calledReads,
  availableToolBytes,
  onRunning,
}: SessionInput) {
  const required = policy.reads.find(
    (name) => name === "readApp" || name === "readComponent"
  )
  const calls = new Map<string, ToolPart>()
  const drafts = new Map<string, StagedProposal>()
  let contextExceeded = false
  let remainingBytes = availableToolBytes
  const activeTools = () =>
    computeActiveTools(
      policy,
      calledReads,
      !required || calledReads.has(required)
    )

  function start(toolName: AgentTool, id: string) {
    if (
      !activeTools().includes(toolName) ||
      calls.has(id) ||
      Array.from(calls.values()).some((part) => part.data.toolName === toolName)
    )
      throw new InvalidToolBatchError()
    const part: ToolPart = {
      type: "data-tool",
      data: { toolName, toolCallId: randomUUID(), state: "running" },
    }
    calls.set(id, part)
    onRunning(part)
  }
  function draft(id: string, proposal: StagedProposal) {
    drafts.set(id, proposal)
    return { draft: true }
  }
  function read<T>(value: T) {
    remainingBytes -= Buffer.byteLength(JSON.stringify(value))
    if (remainingBytes < 0) {
      contextExceeded = true
      throw new ContextLimitError()
    }
    return value
  }
  function bound() {
    if (!baseVersion || !selection) throw new InvalidToolBatchError()
    const { start, end, originalSource } = selection
    return { baseVersionId: baseVersion.id, start, end, originalSource }
  }

  const tools = {
    readApp: tool({
      description: "读取当前已确认版本的完整 App.jsx 与 styles.css。",
      inputSchema: noArgs,
      execute: (_, { toolCallId }) => {
        start("readApp", toolCallId)
        if (!baseVersion || selection) throw new InvalidToolBatchError()
        if (
          !policy.write &&
          Buffer.byteLength(JSON.stringify(baseVersion.files)) > remainingBytes
        ) {
          return read({
            "App.jsx": baseVersion.files["App.jsx"],
            cssOmitted: true,
          })
        }
        return read(baseVersion.files)
      },
    }),
    listComponents: tool({
      description: "读取当前版的组件名称、类型和行号范围。",
      inputSchema: noArgs,
      execute: (_, { toolCallId }) => {
        start("listComponents", toolCallId)
        if (!baseVersion || selection) throw new InvalidToolBatchError()
        const jsx = baseVersion.files["App.jsx"]
        const parsed = parseAndInstrument(jsx, baseVersion.id, {
          includeComponents: true,
        })
        if (!parsed.ok) throw new InvalidToolBatchError()
        return read(
          parsed.componentIndex.map(({ name, kind, start, end }) => ({
            name,
            kind,
            startLine: offsetToLineColumn(jsx, start).line,
            endLine: offsetToLineColumn(jsx, end - 1).line,
          }))
        )
      },
    }),
    readComponent: tool({
      description: "读取已绑定的完整组件声明及参数。",
      inputSchema: noArgs,
      execute: (_, { toolCallId }) => {
        start("readComponent", toolCallId)
        if (selection?.kind !== "component") throw new InvalidToolBatchError()
        return read(selection.originalSource)
      },
    }),
    writeApp: tool({
      description:
        "提交完整的 App.jsx 和 styles.css，两个文件都不能为空，合计不超过 128 KiB。title 填写简短的应用名称（2-12字），不要复述用户提示词。",
      inputSchema: z.strictObject({
        title: z
          .string()
          .trim()
          .min(1)
          .max(120)
          .describe(
            "简短的应用名称（如「番茄钟」「项目看板」），不要复述整句需求。"
          ),
        jsx: source,
        css: source,
        summary,
      }),
      execute: ({ title, jsx, css, summary }, { toolCallId }) => {
        start("writeApp", toolCallId)
        if (selection) throw new InvalidToolBatchError()
        checkSize(jsx, css)
        return draft(toolCallId, {
          kind: "app",
          title,
          files: { "App.jsx": jsx, "styles.css": css },
          summary,
        })
      },
    }),
    editElement: tool({
      description:
        "仅修改所选元素。颜色用十六进制，尺寸用像素数字，prefixIcon 可用 plus。",
      inputSchema: z.strictObject({ change, summary }),
      execute: ({ change, summary }, { toolCallId }) => {
        start("editElement", toolCallId)
        if (!baseVersion || selection?.kind !== "element")
          throw new InvalidToolBatchError()
        const target = bound()
        const { patchedJsx, replacementJsx } = verifyAndApplyElementPatch(
          baseVersion.files["App.jsx"],
          baseVersion.id,
          target,
          change
        )
        checkSize(patchedJsx, baseVersion.files["styles.css"])
        return draft(toolCallId, {
          kind: "element",
          target,
          elementId: selection.elementId,
          scope: selection.scope,
          change,
          replacementSource: replacementJsx,
          summary,
        })
      },
    }),
    editComponent: tool({
      description: "提交已绑定组件的完整同名、同参数函数声明。",
      inputSchema: z.strictObject({ replacementSource: source, summary }),
      execute: ({ replacementSource, summary }, { toolCallId }) => {
        start("editComponent", toolCallId)
        if (!baseVersion || selection?.kind !== "component")
          throw new InvalidToolBatchError()
        const target = bound()
        const { componentId, componentName } = selection
        const { patchedJsx } = verifyAndApplyComponentPatch(
          baseVersion.files["App.jsx"],
          baseVersion.id,
          target,
          componentName,
          replacementSource
        )
        checkSize(patchedJsx, baseVersion.files["styles.css"])
        return draft(toolCallId, {
          kind: "component",
          target,
          componentId,
          componentName,
          replacementSource,
          summary,
        })
      },
    }),
  }

  function finish(state: "done" | "error"): ToolPart[] {
    const parts = Array.from(
      calls.values(),
      ({ data }): ToolPart => ({ type: "data-tool", data: { ...data, state } })
    )
    calls.clear()
    drafts.clear()
    return parts
  }
  return {
    tools,
    activeTools: () =>
      activeTools().filter((name) => name !== "getDiagnostics"),
    fail: () => finish("error"),
    audit(step: { toolCalls: Call[]; toolResults: Call[] }) {
      if (contextExceeded) throw new ContextLimitError()
      const { toolCalls, toolResults } = step
      const names = new Set(toolCalls.map((call) => call.toolName))
      if (
        toolCalls.length !== calls.size ||
        toolCalls.length !== toolResults.length ||
        names.size !== toolCalls.length ||
        (drafts.size > 0 && toolCalls.length !== 1) ||
        toolCalls.some(
          (call) =>
            call.invalid ||
            call.providerExecuted ||
            calls.get(call.toolCallId)?.data.toolName !== call.toolName ||
            !toolResults.some(
              (result) =>
                result.toolCallId === call.toolCallId &&
                result.toolName === call.toolName
            )
        )
      ) {
        throw new InvalidToolBatchError()
      }
      const proposal = drafts.values().next().value
      for (const name of names) {
        if (name === policy.write && proposal) continue
        if (
          calledReads.has(name) ||
          !policy.reads.some((read) => read === name)
        )
          throw new InvalidToolBatchError()
        calledReads.add(name)
      }
      return { proposal, parts: finish("done") }
    },
  }
}
