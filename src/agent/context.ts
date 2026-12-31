import { Buffer } from "node:buffer"
import { type JSXElement, parseSync, Visitor } from "oxc-parser"
import type { VersionDiffSummary } from "../types/api.ts"
import type {
  PublicMessage,
  StagedProposal,
  VersionSnapshot,
} from "../types/project.ts"
import type {
  ComponentSelection,
  Diagnostic,
  ElementSelection,
  Intent,
  Selection,
} from "../types/protocol.ts"
import { executionInstructions } from "./prompts.ts"

// Conservative input allowance, separate from the model's output limit. A
// global write must fit both files in full, including their JSON escaping.
const CONTEXT_BYTES = 96 * 1024
const TOOL_OVERHEAD_BYTES = 4096

export class ContextLimitError extends Error {
  constructor() {
    super("所需源码超出上下文预算，请缩小修改范围或选择具体元素。")
  }
}

function summarize(history: PublicMessage[]) {
  return history.slice(-4).flatMap(({ role, parts }) => {
    const snippets = parts.flatMap((part) => {
      if (part.type === "text") return [part.text]
      if (part.type === "data-plan") return part.data.steps
      return []
    })
    const text = snippets.join(" ").trim()
    if (
      !text ||
      /```|function\s+\w+\s*\(|\b(?:cookie|authorization|BETTER_AUTH_SECRET|MODEL_API_KEY|DATABASE_URL)\b/i.test(
        text
      )
    )
      return []
    return [{ role, text: text.slice(0, 200) }]
  })
}

function componentParamNames(originalSource: string): string[] {
  const { program } = parseSync("App.jsx", originalSource, {
    lang: "jsx",
    sourceType: "unambiguous",
  })
  const fn = program.body[0]
  if (fn?.type !== "FunctionDeclaration") return []
  const first = fn.params[0]
  const parameter = first?.type === "AssignmentPattern" ? first.left : first
  if (parameter?.type === "ObjectPattern") {
    return parameter.properties.flatMap((prop) =>
      prop.type === "Property" &&
      !prop.computed &&
      prop.key.type === "Identifier"
        ? [prop.key.name]
        : []
    )
  }
  return parameter?.type === "Identifier" ? [parameter.name] : []
}

export function buildDecisionPrompt(
  message: string,
  history: PublicMessage[],
  hasVersion: boolean,
  selection?: Selection
) {
  const target = selection && {
    kind: selection.kind,
    scope: selection.scope,
    name:
      selection.kind === "component"
        ? selection.componentName
        : /^<([\w-]+)/.exec(selection.originalSource)?.[1],
    ...(selection.kind === "component"
      ? { props: componentParamNames(selection.originalSource) }
      : {}),
  }
  return JSON.stringify({
    message,
    history: summarize(history),
    hasVersion,
    target,
  })
}

function elementEvidence(jsx: string, selection: ElementSelection) {
  const { start, end } = selection
  const { program } = parseSync("App.jsx", jsx, {
    lang: "jsx",
    sourceType: "unambiguous",
  })
  const owner = program.body.find(
    (node) =>
      node.type === "FunctionDeclaration" &&
      node.start <= start &&
      end <= node.end
  )
  const events: string[] = []
  const referenced = new Set<string>()
  const ranges: { start: number; end: number }[] = []
  const handlers: string[] = []
  let formSubmit: string | undefined
  function collect(element: JSXElement, ancestor: boolean) {
    for (const attr of element.openingElement.attributes) {
      if (
        attr.type !== "JSXAttribute" ||
        attr.name.type !== "JSXIdentifier" ||
        !attr.value
      )
        continue
      const name = attr.name.name
      if (ancestor ? name !== "onSubmit" : !/^on[A-Z]/.test(name)) continue
      const snippet = jsx.slice(attr.start, attr.end)
      if (ancestor) formSubmit = snippet
      else events.push(snippet)
      ranges.push(attr.value)
    }
  }
  new Visitor({
    JSXElement(node) {
      if (node.start === start && node.end === end) collect(node, false)
      else if (
        node.start < start &&
        end < node.end &&
        node.openingElement.name.type === "JSXIdentifier" &&
        node.openingElement.name.name === "form"
      )
        collect(node, true)
    },
    Identifier(node) {
      if (
        ranges.some(
          (range) => range.start <= node.start && node.end <= range.end
        )
      )
        referenced.add(node.name)
    },
  }).visit(program)
  if (owner?.type === "FunctionDeclaration") {
    for (const node of owner.body?.body ?? []) {
      if (
        node.type === "FunctionDeclaration" &&
        node.id &&
        referenced.has(node.id.name)
      ) {
        handlers.push(jsx.slice(node.start, node.end))
      } else if (node.type === "VariableDeclaration") {
        for (const declaration of node.declarations) {
          if (
            declaration.id.type === "Identifier" &&
            referenced.has(declaration.id.name) &&
            (declaration.init?.type === "ArrowFunctionExpression" ||
              declaration.init?.type === "FunctionExpression")
          ) {
            handlers.push(
              `${node.kind} ${jsx.slice(declaration.start, declaration.end)}`
            )
          }
        }
      }
    }
  }
  return {
    jsx: jsx.slice(start, end),
    component:
      owner?.type === "FunctionDeclaration" ? owner.id?.name : undefined,
    events,
    formSubmit,
    handlers,
    guidance:
      "仅按上述事件与处理函数解释。找不到回调定义时，明确说明证据不足。",
  }
}

function componentEvidence(jsx: string, selection: ComponentSelection) {
  const { program } = parseSync("App.jsx", jsx, {
    lang: "jsx",
    sourceType: "unambiguous",
  })
  const fn = program.body.find(
    (node) => node.start === selection.start && node.end === selection.end
  )
  if (fn?.type !== "FunctionDeclaration") return

  const props = new Set<string>()
  const first = fn.params[0]
  const parameter = first?.type === "AssignmentPattern" ? first.left : first
  if (parameter?.type === "ObjectPattern") {
    for (const prop of parameter.properties) {
      if (
        prop.type === "Property" &&
        !prop.computed &&
        prop.key.type === "Identifier"
      )
        props.add(prop.key.name)
    }
  }
  // Only share names from the enclosing file, never sibling declarations or values.
  const topLevel = new Set(["React", "useAppState"])
  for (const node of program.body) {
    if (node === fn) continue
    if (node.type === "FunctionDeclaration" && node.id)
      topLevel.add(node.id.name)
    if (node.type === "VariableDeclaration") {
      for (const { id } of node.declarations) {
        if (id.type === "Identifier") topLevel.add(id.name)
      }
    }
  }
  const dependencies = new Set<string>()
  new Visitor({
    Identifier({ name }) {
      if (topLevel.has(name)) dependencies.add(name)
    },
    JSXOpeningElement({ name }) {
      if (name.type === "JSXIdentifier" && topLevel.has(name.name))
        dependencies.add(name.name)
    },
    MemberExpression({ object, property, computed }) {
      if (
        parameter?.type === "Identifier" &&
        object.type === "Identifier" &&
        object.name === parameter.name &&
        !computed &&
        property.type === "Identifier"
      )
        props.add(property.name)
    },
  }).visit({ ...program, body: [fn] })
  return {
    parameters: fn.params.map(({ start, end }) => jsx.slice(start, end)),
    props: [...props],
    callbacks: [...props].filter((name) => /^on[A-Z]/.test(name)),
    dependencies: [...dependencies],
  }
}

export type AgentContextInput = {
  message: string
  intent: Intent
  history: PublicMessage[]
  selection?: Selection
  baseVersion: VersionSnapshot | null
  parentVersionDiff?: VersionDiffSummary
  repair?: { failedProposal: StagedProposal; diagnostic: Diagnostic }
  maxContextBytes?: number
}

export function buildAgentContext(input: AgentContextInput) {
  const { intent, selection, baseVersion, repair } = input
  const target = selection?.kind ?? "app"
  const element =
    selection?.kind === "element" && baseVersion
      ? elementEvidence(baseVersion.files["App.jsx"], selection)
      : undefined
  const failed = repair?.failedProposal
  const failedChange =
    failed?.kind === "app"
      ? failed.files
      : failed?.kind === "element"
        ? { change: failed.change, replacementSource: failed.replacementSource }
        : failed?.replacementSource
  const required = {
    message: input.message,
    intent,
    target,
    scope: selection?.scope,
    element,
    parentVersionDiff:
      intent === "answer" ? input.parentVersionDiff : undefined,
    component:
      selection?.kind === "component" ? selection.componentName : undefined,
    componentContext:
      selection?.kind === "component" && baseVersion
        ? componentEvidence(baseVersion.files["App.jsx"], selection)
        : undefined,
    originalComponent:
      repair && selection?.kind === "component"
        ? selection.originalSource
        : undefined,
    diagnostic: repair?.diagnostic,
    failedChange,
  }
  const history = repair ? [] : summarize(input.history)
  const budget =
    (input.maxContextBytes ?? CONTEXT_BYTES) -
    Buffer.byteLength(executionInstructions) -
    TOOL_OVERHEAD_BYTES
  const requiredSource =
    !repair && intent === "update" && baseVersion
      ? target === "app"
        ? baseVersion.files
        : selection?.kind === "component"
          ? selection.originalSource
          : undefined
      : undefined
  const reserve = requiredSource
    ? Buffer.byteLength(JSON.stringify(requiredSource))
    : 0
  let summary = baseVersion?.summary
  for (;;) {
    const prompt = JSON.stringify({ ...required, summary, history })
    const availableToolBytes = budget - Buffer.byteLength(prompt)
    if (availableToolBytes >= reserve) return { prompt, availableToolBytes }
    if (history.length) history.splice(0, 2)
    else if (summary) summary = undefined
    else throw new ContextLimitError()
  }
}
