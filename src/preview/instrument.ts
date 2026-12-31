import type {
  CallExpression,
  JSXAttribute,
  JSXElement,
  JSXOpeningElement,
  Node,
  Function as OxcFunction,
  Program,
} from "oxc-parser"
import { parseSync, visitorKeys } from "oxc-parser"
import type {
  ComponentMapping,
  Diagnostic,
  ElementMapping,
  InstrumentOptions,
  InstrumentResult,
} from "@/types"

export const RESERVED_NODE_ATTR = "data-node"
export const RESERVED_ICON_ATTR = "data-atoms-icon"

export type ParseAndInstrumentResult =
  ({ ok: true } & InstrumentResult) | { ok: false; diagnostic: Diagnostic }

const LOOP_STATEMENT_TYPES = new Set([
  "ForStatement",
  "ForOfStatement",
  "ForInStatement",
  "WhileStatement",
  "DoWhileStatement",
])

const LOOP_ARRAY_METHODS = new Set(["map", "flatMap"])

const BANNED_MODULE_DECLARATION_TYPES = new Set([
  "ImportDeclaration",
  "ExportNamedDeclaration",
  "ExportDefaultDeclaration",
  "ExportAllDeclaration",
])

const UPPERCASE_RE = /^[A-Z]/
const LOWERCASE_RE = /^[a-z]/

export function offsetToLineColumn(
  source: string,
  offset: number
): { line: number; column: number } {
  const clamped = Math.max(0, Math.min(offset, source.length))
  let line = 1
  let lineStart = 0
  for (let i = 0; i < clamped; i++) {
    if (source.charCodeAt(i) === 10) {
      line += 1
      lineStart = i + 1
    }
  }
  return { line, column: clamped - lineStart + 1 }
}

function makeTransformDiagnostic(
  source: string,
  offset: number,
  message: string
): Diagnostic {
  const { line, column } = offsetToLineColumn(source, offset)
  return {
    phase: "compile",
    code: "JSX_TRANSFORM",
    file: "App.jsx",
    line,
    column,
    message,
  }
}

function isAstNode(value: unknown): value is Node {
  return (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    typeof value.type === "string"
  )
}

function getChildKeys(node: Node): Array<string> {
  return Object.hasOwn(visitorKeys, node.type) ? visitorKeys[node.type] : []
}

function visitChildren(node: Node, visit: (child: Node) => void): void {
  const record = node as unknown as Record<string, unknown>
  for (const key of getChildKeys(node)) {
    const child = record[key]
    if (Array.isArray(child)) {
      for (const item of child) {
        if (isAstNode(item)) {
          visit(item)
        }
      }
    } else if (isAstNode(child)) {
      visit(child)
    }
  }
}

function getMemberPropertyName(node: Node): string | null {
  if (node.type !== "MemberExpression") {
    return null
  }
  if (!node.computed && node.property.type === "Identifier") {
    return node.property.name
  }
  if (
    node.computed &&
    node.property.type === "Literal" &&
    typeof node.property.value === "string"
  ) {
    return node.property.value
  }
  return null
}

function isReactDomObject(node: Node): boolean {
  if (node.type === "Identifier" && node.name === "ReactDOM") {
    return true
  }
  if (node.type === "MemberExpression") {
    const prop = getMemberPropertyName(node)
    if (prop === "ReactDOM") {
      return true
    }
  }
  return false
}

function isForbiddenMountCall(node: CallExpression): boolean {
  const callee = node.callee
  if (callee.type === "Identifier" && callee.name === "createRoot") {
    return true
  }
  if (callee.type === "MemberExpression") {
    const propName = getMemberPropertyName(callee)
    if (
      (propName === "createRoot" || propName === "render") &&
      isReactDomObject(callee.object)
    ) {
      return true
    }
  }
  return false
}

function isLoopCallExpression(node: CallExpression): boolean {
  const callee = node.callee
  if (callee.type !== "MemberExpression") {
    return false
  }
  const propName = getMemberPropertyName(callee)
  return propName !== null && LOOP_ARRAY_METHODS.has(propName)
}

function findAttribute(
  openingElement: JSXOpeningElement,
  attrName: string
): JSXAttribute | null {
  for (const attr of openingElement.attributes) {
    if (
      attr.type === "JSXAttribute" &&
      attr.name.type === "JSXIdentifier" &&
      attr.name.name === attrName
    ) {
      return attr
    }
  }
  return null
}

interface DeclaredIdentifier {
  name: string
  start: number
}

function collectPatternIdentifiers(
  node: Node,
  out: Array<DeclaredIdentifier>
): void {
  if (node.type === "Identifier") {
    out.push({ name: node.name, start: node.start })
    return
  }
  if (node.type === "ObjectPattern") {
    for (const prop of node.properties) {
      if (prop.type === "RestElement") {
        collectPatternIdentifiers(prop.argument, out)
      } else {
        collectPatternIdentifiers(prop.value, out)
      }
    }
    return
  }
  if (node.type === "ArrayPattern") {
    for (const elem of node.elements) {
      if (elem) {
        collectPatternIdentifiers(elem, out)
      }
    }
    return
  }
  if (node.type === "AssignmentPattern") {
    collectPatternIdentifiers(node.left, out)
    return
  }
  if (node.type === "RestElement") {
    collectPatternIdentifiers(node.argument, out)
  }
}

export function validateAstConstraints(
  program: Program,
  source: string
): Diagnostic | null {
  const state: {
    moduleError: Diagnostic | null
    reservedAttrError: Diagnostic | null
    mountCallError: Diagnostic | null
  } = {
    moduleError: null,
    reservedAttrError: null,
    mountCallError: null,
  }

  function scanAll(node: Node): void {
    if (state.moduleError !== null) {
      return
    }
    if (BANNED_MODULE_DECLARATION_TYPES.has(node.type)) {
      state.moduleError = makeTransformDiagnostic(
        source,
        node.start,
        "禁止使用 import/export 模块语法，请在单文件 App.jsx 中直接使用全局变量 React 与 useAppState。"
      )
      return
    }
    if (node.type === "ImportExpression") {
      state.moduleError = makeTransformDiagnostic(
        source,
        node.start,
        "禁止使用动态 import() 语法。"
      )
      return
    }
    if (state.reservedAttrError === null && node.type === "JSXOpeningElement") {
      const reservedAttr = findAttribute(node, RESERVED_NODE_ATTR)
      if (reservedAttr !== null) {
        state.reservedAttrError = makeTransformDiagnostic(
          source,
          reservedAttr.start,
          `RESERVED_ATTRIBUTE: 源码中禁止手写保留属性 "${RESERVED_NODE_ATTR}"，该属性由编译器自动注入。`
        )
      }
    }
    visitChildren(node, scanAll)
  }

  scanAll(program)
  if (state.moduleError !== null) {
    return state.moduleError
  }

  // Reject top-level ReactDOM.createRoot / createRoot / ReactDOM.render calls
  function scanTopLevelCalls(node: Node): void {
    if (state.mountCallError !== null) {
      return
    }
    if (
      node.type === "FunctionDeclaration" ||
      node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression"
    ) {
      return
    }
    if (node.type === "CallExpression" && isForbiddenMountCall(node)) {
      state.mountCallError = makeTransformDiagnostic(
        source,
        node.start,
        "禁止在顶层调用 ReactDOM.createRoot / createRoot / ReactDOM.render，运行时会自动挂载 App 组件。"
      )
      return
    }
    visitChildren(node, scanTopLevelCalls)
  }

  for (const stmt of program.body) {
    scanTopLevelCalls(stmt)
    if (state.mountCallError !== null) {
      return state.mountCallError
    }
  }

  if (state.reservedAttrError !== null) {
    return state.reservedAttrError
  }

  function checkRuntimeBinding({
    name,
    start,
  }: DeclaredIdentifier): Diagnostic | null {
    if (name !== "React" && name !== "useAppState") {
      return null
    }
    return makeTransformDiagnostic(
      source,
      start,
      `React 和 useAppState 由运行时注入，禁止在顶层重新声明 ${name}。请直接使用 useAppState 保存数据，不要访问 localStorage 或 sessionStorage。`
    )
  }

  // Check top-level bindings, including names introduced by destructuring.
  const appFnDecls: Array<OxcFunction> = []
  const appOtherDecls: Array<{ kind: string; start: number }> = []

  for (const stmt of program.body) {
    if (
      stmt.type === "FunctionDeclaration" ||
      stmt.type === "ClassDeclaration"
    ) {
      if (!stmt.id) continue
      const error = checkRuntimeBinding(stmt.id)
      if (error) return error
      if (stmt.id.name !== "App") continue
      if (stmt.type === "FunctionDeclaration") {
        appFnDecls.push(stmt)
      } else {
        appOtherDecls.push({ kind: "class", start: stmt.start })
      }
    } else if (stmt.type === "VariableDeclaration") {
      for (const decl of stmt.declarations) {
        const ids: Array<DeclaredIdentifier> = []
        collectPatternIdentifiers(decl.id, ids)
        for (const id of ids) {
          const error = checkRuntimeBinding(id)
          if (error) return error
          if (id.name === "App") {
            appOtherDecls.push({ kind: stmt.kind, start: decl.start })
          }
        }
      }
    }
  }

  if (appFnDecls.length > 1) {
    const duplicate = appFnDecls[1]
    return makeTransformDiagnostic(
      source,
      duplicate.start,
      "检测到重复的顶层 App 函数声明，App.jsx 中只能定义一个 `function App()`。"
    )
  }

  if (appFnDecls.length === 1 && appOtherDecls.length > 0) {
    const duplicate = appOtherDecls[0]
    return makeTransformDiagnostic(
      source,
      duplicate.start,
      "检测到重复的顶层 App 声明，App.jsx 中只能定义一个 `function App()`。"
    )
  }

  if (appFnDecls.length === 0) {
    if (appOtherDecls.length > 0) {
      const other = appOtherDecls[0]
      return makeTransformDiagnostic(
        source,
        other.start,
        `顶层入口组件必须使用函数声明 \`function App()\` 定义，不能使用 \`${other.kind} App\`。`
      )
    }
    return makeTransformDiagnostic(
      source,
      0,
      "缺少顶层入口组件声明，请在 App.jsx 中定义 `function App()`。"
    )
  }

  return null
}

function classifyComponentKind(name: string): ComponentMapping["kind"] {
  if (name === "App") {
    return "root"
  }
  if (name.endsWith("Page")) {
    return "page"
  }
  return "component"
}

export function instrumentProgram(
  program: Program,
  source: string,
  sourceKey: string,
  options?: InstrumentOptions
): InstrumentResult {
  // 1. Collect top-level named capitalized FunctionDeclarations
  const components: Array<ComponentMapping> = []
  const componentByNode = new WeakMap<OxcFunction, ComponentMapping>()
  const componentNames = new Set<string>()

  for (const stmt of program.body) {
    if (
      stmt.type === "FunctionDeclaration" &&
      stmt.id !== null &&
      UPPERCASE_RE.test(stmt.id.name)
    ) {
      const name = stmt.id.name
      const mapping: ComponentMapping = {
        id: `cmp:${stmt.start}:${stmt.end}`,
        sourceKey,
        file: "App.jsx",
        name,
        kind: classifyComponentKind(name),
        start: stmt.start,
        end: stmt.end,
      }
      components.push(mapping)
      componentByNode.set(stmt, mapping)
      componentNames.add(name)
    }
  }

  // 2. First pass: count JSX call sites and detect loop usage per component
  const callCounts = new Map<string, number>()
  const calledInLoop = new Set<string>()
  const componentCallEdges = new Map<string, Set<string>>()

  function analyzeCalls(
    node: Node,
    enclosingComponent: ComponentMapping | null,
    inLoop: boolean
  ): void {
    let nextComponent = enclosingComponent
    if (node.type === "FunctionDeclaration") {
      const matched = componentByNode.get(node)
      if (matched !== undefined) {
        nextComponent = matched
      }
    }

    if (
      node.type === "JSXOpeningElement" &&
      node.name.type === "JSXIdentifier" &&
      UPPERCASE_RE.test(node.name.name) &&
      componentNames.has(node.name.name)
    ) {
      const targetName = node.name.name
      callCounts.set(targetName, (callCounts.get(targetName) ?? 0) + 1)
      if (inLoop) {
        calledInLoop.add(targetName)
      }
      if (nextComponent !== null) {
        let edges = componentCallEdges.get(nextComponent.name)
        if (!edges) {
          edges = new Set<string>()
          componentCallEdges.set(nextComponent.name, edges)
        }
        edges.add(targetName)
      }
    }

    if (LOOP_STATEMENT_TYPES.has(node.type)) {
      visitChildren(node, (child) => {
        analyzeCalls(child, nextComponent, true)
      })
      return
    }

    if (node.type === "CallExpression" && isLoopCallExpression(node)) {
      analyzeCalls(node.callee, nextComponent, inLoop)
      for (const arg of node.arguments) {
        analyzeCalls(arg, nextComponent, true)
      }
      return
    }

    visitChildren(node, (child) => {
      analyzeCalls(child, nextComponent, inLoop)
    })
  }

  analyzeCalls(program, null, false)

  // Compute reusable/repeated components (including transitive children)
  const repeatedComponents = new Set<string>()
  for (const name of componentNames) {
    if (name === "App") {
      continue
    }
    const count = callCounts.get(name) ?? 0
    if (count > 1 || calledInLoop.has(name)) {
      repeatedComponents.add(name)
    }
  }

  const queue = Array.from(repeatedComponents)
  while (queue.length > 0) {
    const current = queue.pop()
    if (current === undefined) {
      break
    }
    const callees = componentCallEdges.get(current)
    if (!callees) {
      continue
    }
    for (const callee of callees) {
      if (callee !== "App" && !repeatedComponents.has(callee)) {
        repeatedComponents.add(callee)
        queue.push(callee)
      }
    }
  }

  // 3. Second pass: index native lowercase JSX elements and collect data-node insertions
  const elementIndex: Array<ElementMapping> = []
  const insertions: Array<{ offset: number; text: string }> = []

  function indexElements(
    node: Node,
    enclosingComponent: ComponentMapping | null,
    inLoop: boolean,
    insideSyntheticIcon: boolean
  ): void {
    let nextComponent = enclosingComponent
    if (node.type === "FunctionDeclaration") {
      const matched = componentByNode.get(node)
      if (matched !== undefined) {
        nextComponent = matched
      }
    }

    if (node.type === "JSXElement") {
      const opening = node.openingElement
      const reservedAttr = findAttribute(opening, RESERVED_NODE_ATTR)
      if (reservedAttr !== null) {
        throw new Error(
          `RESERVED_ATTRIBUTE: Source JSX already contains reserved attribute "${RESERVED_NODE_ATTR}" at offset ${reservedAttr.start}.`
        )
      }

      const isSyntheticIcon =
        insideSyntheticIcon ||
        findAttribute(opening, RESERVED_ICON_ATTR) !== null

      if (
        !isSyntheticIcon &&
        opening.name.type === "JSXIdentifier" &&
        LOWERCASE_RE.test(opening.name.name)
      ) {
        const id = `el:${node.start}:${node.end}`
        const isRepeated =
          inLoop ||
          (nextComponent !== null && repeatedComponents.has(nextComponent.name))

        const mapping: ElementMapping = {
          id,
          sourceKey,
          file: "App.jsx",
          tag: opening.name.name,
          start: node.start,
          end: node.end,
          componentName: nextComponent ? nextComponent.name : "App",
          ...(nextComponent ? { componentId: nextComponent.id } : {}),
          repeatedContext: isRepeated,
        }
        elementIndex.push(mapping)
        insertions.push({
          offset: opening.name.end,
          text: ` ${RESERVED_NODE_ATTR}="${id}"`,
        })
      }

      // Traverse opening attributes and children
      visitChildren(node, (child) => {
        indexElements(child, nextComponent, inLoop, isSyntheticIcon)
      })
      return
    }

    if (LOOP_STATEMENT_TYPES.has(node.type)) {
      visitChildren(node, (child) => {
        indexElements(child, nextComponent, true, insideSyntheticIcon)
      })
      return
    }

    if (node.type === "CallExpression" && isLoopCallExpression(node)) {
      indexElements(node.callee, nextComponent, inLoop, insideSyntheticIcon)
      for (const arg of node.arguments) {
        indexElements(arg, nextComponent, true, insideSyntheticIcon)
      }
      return
    }

    visitChildren(node, (child) => {
      indexElements(child, nextComponent, inLoop, insideSyntheticIcon)
    })
  }

  indexElements(program, null, false, false)

  // 4. Apply insertions in reverse offset order so earlier offsets never drift
  insertions.sort((a, b) => b.offset - a.offset)
  let code = source
  for (const ins of insertions) {
    code = code.slice(0, ins.offset) + ins.text + code.slice(ins.offset)
  }

  return {
    code,
    elementIndex,
    componentIndex: options?.includeComponents ? components : [],
  }
}

export function parseAndInstrument(
  source: string,
  sourceKey: string,
  options?: InstrumentOptions
): ParseAndInstrumentResult {
  const parsed = parseSync("App.jsx", source, {
    lang: "jsx",
    sourceType: "unambiguous",
  })

  if (parsed.errors.length > 0) {
    const firstError = parsed.errors[0]
    const labelOffset = firstError.labels[0]?.start
    const pos =
      typeof labelOffset === "number"
        ? offsetToLineColumn(source, labelOffset)
        : undefined
    return {
      ok: false,
      diagnostic: {
        phase: "compile",
        code: "JSX_PARSE",
        file: "App.jsx",
        ...(pos ? { line: pos.line, column: pos.column } : {}),
        message: firstError.message,
      },
    }
  }

  const constraintError = validateAstConstraints(parsed.program, source)
  if (constraintError !== null) {
    return {
      ok: false,
      diagnostic: constraintError,
    }
  }

  const result = instrumentProgram(parsed.program, source, sourceKey, options)
  return {
    ok: true,
    ...result,
  }
}

export type { JSXElement }
