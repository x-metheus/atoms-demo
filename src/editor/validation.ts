import type { Node, Function as OxcFunction } from "oxc-parser"
import { parseSync, visitorKeys } from "oxc-parser"
import type {
  AppFiles,
  BoundTarget,
  ComponentMapping,
  Diagnostic,
  ElementChange,
  ElementMapping,
  Selection,
} from "@/types"
import {
  offsetToLineColumn,
  parseAndInstrument,
  RESERVED_NODE_ATTR,
  validateAstConstraints,
} from "../preview/instrument.ts"
import { applyElementChange, PatchError, patchRange } from "./patch.ts"

export const MAX_APP_FILE_BYTES = 128 * 1024

const textEncoder = new TextEncoder()

const BANNED_SNIPPET_NODE_TYPES = new Set([
  "ImportDeclaration",
  "ExportNamedDeclaration",
  "ExportDefaultDeclaration",
  "ExportAllDeclaration",
  "ImportExpression",
])

function utf8ByteLength(text: string): number {
  return textEncoder.encode(text).byteLength
}

export type ValidateAppFilesResult =
  { ok: true } | { ok: false; diagnostic: Diagnostic }

export function validateAppFileSizes(files: AppFiles): ValidateAppFilesResult {
  if (
    typeof files["App.jsx"] !== "string" ||
    typeof files["styles.css"] !== "string"
  ) {
    return {
      ok: false,
      diagnostic: {
        phase: "compile",
        code: "JSX_TRANSFORM",
        file: "App.jsx",
        message: "项目文件必须包含有效的 App.jsx 与 styles.css 字符串。",
      },
    }
  }

  const jsxBytes = utf8ByteLength(files["App.jsx"])
  const cssBytes = utf8ByteLength(files["styles.css"])
  if (jsxBytes > MAX_APP_FILE_BYTES) {
    return {
      ok: false,
      diagnostic: {
        phase: "compile",
        code: "JSX_TRANSFORM",
        file: "App.jsx",
        message: "App.jsx 体积超过 128 KiB 上限。",
      },
    }
  }

  if (cssBytes > MAX_APP_FILE_BYTES) {
    return {
      ok: false,
      diagnostic: {
        phase: "compile",
        code: "JSX_TRANSFORM",
        file: "App.jsx",
        message: "styles.css 体积超过 128 KiB 上限。",
      },
    }
  }

  if (jsxBytes + cssBytes > MAX_APP_FILE_BYTES) {
    return {
      ok: false,
      diagnostic: {
        phase: "compile",
        code: "JSX_TRANSFORM",
        file: "App.jsx",
        message: "App.jsx 与 styles.css 总体积超过 128 KiB 上限。",
      },
    }
  }

  return { ok: true }
}

export function validateFullAppFiles(files: AppFiles): ValidateAppFilesResult {
  const sizes = validateAppFileSizes(files)
  if (!sizes.ok) return sizes
  const parsed = parseSync("App.jsx", files["App.jsx"], {
    lang: "jsx",
    sourceType: "unambiguous",
  })

  if (parsed.errors.length > 0) {
    const firstError = parsed.errors[0]
    const labelOffset = firstError.labels[0]?.start
    const pos =
      typeof labelOffset === "number"
        ? offsetToLineColumn(files["App.jsx"], labelOffset)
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

  const constraintError = validateAstConstraints(
    parsed.program,
    files["App.jsx"]
  )
  if (constraintError !== null) {
    return {
      ok: false,
      diagnostic: constraintError,
    }
  }

  return { ok: true }
}

export type VerifySelectionResult =
  | {
      ok: true
      target: BoundTarget
      mapping: ElementMapping | ComponentMapping
    }
  | {
      ok: false
      status: 400 | 409 | 422
      code: string
      message: string
    }

export function verifySelectionOnServer(
  baseJsx: string,
  baseVersionId: string,
  selection: Selection,
  options?: { componentsEnabled?: boolean }
): VerifySelectionResult {
  if (typeof baseVersionId !== "string" || baseVersionId.length === 0) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_BASE_VERSION",
      message: "缺少有效的 baseVersionId。",
    }
  }

  if (selection.sourceKey !== baseVersionId) {
    return {
      ok: false,
      status: 409,
      code: "STALE_SELECTION",
      message: "选区对应的版本已过期，请基于最新版本重新选择目标。",
    }
  }

  if (selection.kind === "component" && !options?.componentsEnabled) {
    return {
      ok: false,
      status: 400,
      code: "COMPONENT_EDIT_DISABLED",
      message: "组件级编辑功能未启用，已拒绝绑定组件选区。",
    }
  }

  if (
    !Number.isSafeInteger(selection.start) ||
    !Number.isSafeInteger(selection.end) ||
    selection.start < 0 ||
    selection.end > baseJsx.length ||
    selection.start >= selection.end
  ) {
    return {
      ok: false,
      status: 422,
      code: "INVALID_SELECTION_BOUNDS",
      message: "选区源码偏移范围无效。",
    }
  }

  const instrumented = parseAndInstrument(baseJsx, baseVersionId, {
    includeComponents: Boolean(options?.componentsEnabled),
  })

  if (!instrumented.ok) {
    return {
      ok: false,
      status: 422,
      code: instrumented.diagnostic.code,
      message: instrumented.diagnostic.message,
    }
  }

  if (selection.kind === "element") {
    const mapping = instrumented.elementIndex.find(
      (item) => item.id === selection.elementId
    )
    if (!mapping) {
      return {
        ok: false,
        status: 409,
        code: "SELECTION_NOT_FOUND",
        message: "未在当前版本源码中找到对应的元素节点。",
      }
    }

    if (mapping.start !== selection.start || mapping.end !== selection.end) {
      return {
        ok: false,
        status: 409,
        code: "SELECTION_BOUNDS_MISMATCH",
        message: "元素选区的偏移范围与服务端解析结果不一致。",
      }
    }

    const actualSlice = baseJsx.slice(mapping.start, mapping.end)
    if (actualSlice !== selection.originalSource) {
      return {
        ok: false,
        status: 409,
        code: "SELECTION_SOURCE_MISMATCH",
        message: "元素选区的原始源码与服务端版本不匹配。",
      }
    }

    const rawScope: string = selection.scope
    if (rawScope !== "single" && rawScope !== "all-matching") {
      return {
        ok: false,
        status: 400,
        code: "INVALID_SELECTION_SCOPE",
        message: "无效的元素选区作用域。",
      }
    }

    if (mapping.repeatedContext && rawScope !== "all-matching") {
      return {
        ok: false,
        status: 422,
        code: "REPEATED_SCOPE_CONFIRMATION_REQUIRED",
        message:
          "该元素位于列表渲染或复用组件中，必须确认作用范围为 all-matching 才可修改。",
      }
    }

    return {
      ok: true,
      target: {
        baseVersionId,
        start: mapping.start,
        end: mapping.end,
        originalSource: actualSlice,
      },
      mapping,
    }
  }

  const selectionKind: string = selection.kind
  if (selectionKind !== "component") {
    return {
      ok: false,
      status: 400,
      code: "INVALID_SELECTION_KIND",
      message: "不支持的选区类型。",
    }
  }

  const mapping = instrumented.componentIndex.find(
    (item) => item.id === selection.componentId
  )
  if (!mapping) {
    return {
      ok: false,
      status: 409,
      code: "COMPONENT_NOT_FOUND",
      message: "未在当前版本源码中找到对应的顶层组件。",
    }
  }

  if (mapping.kind === "root") {
    return {
      ok: false,
      status: 422,
      code: "ROOT_COMPONENT_NOT_EDITABLE",
      message:
        "根组件 App 仅支持定位，修改共享状态或路由请清除引用后发起全局修改。",
    }
  }

  if (
    mapping.name !== selection.componentName ||
    mapping.start !== selection.start ||
    mapping.end !== selection.end
  ) {
    return {
      ok: false,
      status: 409,
      code: "SELECTION_BOUNDS_MISMATCH",
      message: "组件选区的名称或偏移范围与服务端解析结果不一致。",
    }
  }

  const actualSlice = baseJsx.slice(mapping.start, mapping.end)
  if (actualSlice !== selection.originalSource) {
    return {
      ok: false,
      status: 409,
      code: "SELECTION_SOURCE_MISMATCH",
      message: "组件选区的原始源码与服务端版本不匹配。",
    }
  }

  const componentScope: string = selection.scope
  if (componentScope !== "all-matching") {
    return {
      ok: false,
      status: 422,
      code: "INVALID_COMPONENT_SCOPE",
      message: "组件选区作用域必须为 all-matching。",
    }
  }

  return {
    ok: true,
    target: {
      baseVersionId,
      start: mapping.start,
      end: mapping.end,
      originalSource: actualSlice,
    },
    mapping,
  }
}

export function verifyAndApplyElementPatch(
  baseJsx: string,
  baseVersionId: string,
  target: BoundTarget,
  change: ElementChange,
  options?: { allowReplace?: boolean }
): { replacementJsx: string; patchedJsx: string } {
  if (target.baseVersionId !== baseVersionId) {
    throw new PatchError(
      409,
      "STALE_OR_INVALID_SELECTION",
      "STALE_OR_INVALID_SELECTION: Target baseVersionId does not match baseVersionId."
    )
  }

  const { replacementJsx, patchedJsx } = applyElementChange(
    baseJsx,
    target,
    change,
    options
  )

  const fullValidation = validateFullAppFiles({
    "App.jsx": patchedJsx,
    "styles.css": "",
  })
  if (!fullValidation.ok) {
    throw new PatchError(
      422,
      fullValidation.diagnostic.code,
      fullValidation.diagnostic.message
    )
  }

  return { replacementJsx, patchedJsx }
}

function serializePattern(node: Node, source: string): string {
  if (node.type === "Identifier") {
    return `id:${node.name}`
  }
  if (node.type === "RestElement") {
    return `rest:${serializePattern(node.argument, source)}`
  }
  if (node.type === "AssignmentPattern") {
    const right = source
      .slice(node.right.start, node.right.end)
      .replace(/\s+/g, " ")
      .trim()
    return `assign:${serializePattern(node.left, source)}=${right}`
  }
  if (node.type === "ArrayPattern") {
    const elems = node.elements.map((el) =>
      el === null ? "hole" : serializePattern(el, source)
    )
    return `arr:[${elems.join(",")}]`
  }
  if (node.type === "ObjectPattern") {
    const entries = node.properties.map((prop) => {
      if (prop.type === "RestElement") {
        return `rest:${serializePattern(prop.argument, source)}`
      }
      const key = prop.computed
        ? `[${source.slice(prop.key.start, prop.key.end).replace(/\s+/g, " ").trim()}]`
        : prop.key.type === "Identifier"
          ? prop.key.name
          : prop.key.type === "Literal"
            ? String(prop.key.value)
            : source.slice(prop.key.start, prop.key.end).trim()
      return `prop:${key}=${serializePattern(prop.value, source)}`
    })
    entries.sort()
    return `obj:{${entries.join(",")}}`
  }
  return source.slice(node.start, node.end).replace(/\s+/g, " ").trim()
}

function getFunctionSignature(fn: OxcFunction, source: string): string {
  const flags = `${fn.async ? "async:" : ""}${fn.generator ? "gen:" : ""}`
  const params = fn.params.map((param) => serializePattern(param, source))
  return `${flags}(${params.join(",")})`
}

function checkSnippetForbiddenNodes(node: Node): string | null {
  if (BANNED_SNIPPET_NODE_TYPES.has(node.type)) {
    return "组件替换代码中禁止使用 import/export 或动态 import() 语法。"
  }
  if (node.type === "JSXOpeningElement") {
    for (const attr of node.attributes) {
      if (
        attr.type === "JSXAttribute" &&
        attr.name.type === "JSXIdentifier" &&
        attr.name.name === RESERVED_NODE_ATTR
      ) {
        return `RESERVED_ATTRIBUTE: 组件替换代码中禁止包含保留属性 "${RESERVED_NODE_ATTR}"。`
      }
    }
  }
  const keys = (visitorKeys as Record<string, Array<string> | undefined>)[
    node.type
  ]
  if (!keys) {
    return null
  }
  const record = node as unknown as Record<string, unknown>
  for (const key of keys) {
    const child = record[key]
    if (Array.isArray(child)) {
      for (const item of child) {
        if (typeof item === "object" && item !== null && "type" in item) {
          const err = checkSnippetForbiddenNodes(item as Node)
          if (err !== null) {
            return err
          }
        }
      }
    } else if (typeof child === "object" && child !== null && "type" in child) {
      const err = checkSnippetForbiddenNodes(child as Node)
      if (err !== null) {
        return err
      }
    }
  }
  return null
}

const BANNED_COMPONENT_GLOBALS = new Set([
  "fetch",
  "XMLHttpRequest",
  "WebSocket",
  "localStorage",
  "sessionStorage",
  "eval",
  "Function",
])

function collectUseAppStateKeys(node: Node, out: Set<string>): boolean {
  let usesHook = false
  if (
    node.type === "CallExpression" &&
    node.callee.type === "Identifier" &&
    node.callee.name === "useAppState"
  ) {
    usesHook = true
    const firstArg = node.arguments[0]
    if (firstArg?.type === "Literal" && typeof firstArg.value === "string") {
      out.add(firstArg.value)
    } else {
      out.add("__dynamic__")
    }
  }
  const keys = (visitorKeys as Record<string, Array<string> | undefined>)[
    node.type
  ]
  if (!keys) return usesHook
  const record = node as unknown as Record<string, unknown>
  for (const key of keys) {
    const child = record[key]
    if (Array.isArray(child)) {
      for (const item of child) {
        if (typeof item === "object" && item !== null && "type" in item) {
          if (collectUseAppStateKeys(item as Node, out)) usesHook = true
        }
      }
    } else if (typeof child === "object" && child !== null && "type" in child) {
      if (collectUseAppStateKeys(child as Node, out)) usesHook = true
    }
  }
  return usesHook
}

function checkComponentSafety(node: Node): string | null {
  if (
    node.type === "CallExpression" &&
    node.callee.type === "Identifier" &&
    BANNED_COMPONENT_GLOBALS.has(node.callee.name)
  ) {
    return `组件替换代码中禁止调用受限全局 API "${node.callee.name}"。`
  }
  if (
    node.type === "NewExpression" &&
    node.callee.type === "Identifier" &&
    BANNED_COMPONENT_GLOBALS.has(node.callee.name)
  ) {
    return `组件替换代码中禁止构造受限全局对象 "${node.callee.name}"。`
  }
  if (
    node.type === "MemberExpression" &&
    node.object.type === "Identifier" &&
    ((node.object.name === "window" &&
      !node.computed &&
      node.property.type === "Identifier" &&
      (node.property.name === "parent" ||
        node.property.name === "top" ||
        node.property.name === "localStorage" ||
        node.property.name === "sessionStorage" ||
        node.property.name === "fetch")) ||
      (node.object.name === "document" &&
        !node.computed &&
        node.property.type === "Identifier" &&
        node.property.name === "cookie"))
  ) {
    return `组件替换代码中禁止访问宿主或存储接口 "${node.object.name}.${node.property.name}"。`
  }
  const keys = (visitorKeys as Record<string, Array<string> | undefined>)[
    node.type
  ]
  if (!keys) return null
  const record = node as unknown as Record<string, unknown>
  for (const key of keys) {
    const child = record[key]
    if (Array.isArray(child)) {
      for (const item of child) {
        if (typeof item === "object" && item !== null && "type" in item) {
          const err = checkComponentSafety(item as Node)
          if (err !== null) return err
        }
      }
    } else if (typeof child === "object" && child !== null && "type" in child) {
      const err = checkComponentSafety(child as Node)
      if (err !== null) return err
    }
  }
  return null
}

export function verifyAndApplyComponentPatch(
  baseJsx: string,
  baseVersionId: string,
  target: BoundTarget,
  componentName: string,
  replacementSource: string
): { replacementSource: string; patchedJsx: string } {
  if (componentName === "App") {
    throw new PatchError(
      422,
      "ROOT_COMPONENT_NOT_EDITABLE",
      "根组件 App 不允许通过组件局部替换修改。"
    )
  }

  // Verify range and baseVersionId upfront
  patchRange(baseJsx, baseVersionId, target, target.originalSource)

  if (
    typeof replacementSource !== "string" ||
    replacementSource.trim().length === 0
  ) {
    throw new PatchError(
      422,
      "INVALID_COMPONENT_REPLACEMENT",
      "组件替换代码不能为空。"
    )
  }

  // Parse original target component
  const parsedOriginal = parseSync("App.jsx", target.originalSource, {
    lang: "jsx",
    sourceType: "unambiguous",
  })
  if (
    parsedOriginal.errors.length > 0 ||
    parsedOriginal.program.body.length !== 1 ||
    parsedOriginal.program.body[0].type !== "FunctionDeclaration" ||
    parsedOriginal.program.body[0].id?.name !== componentName
  ) {
    throw new PatchError(
      422,
      "INVALID_ORIGINAL_COMPONENT",
      `原始选区不是合法的顶层函数组件 ${componentName}。`
    )
  }
  const originalFn = parsedOriginal.program.body[0]

  // Parse replacement snippet standalone
  const parsedReplacement = parseSync("App.jsx", replacementSource, {
    lang: "jsx",
    sourceType: "unambiguous",
  })
  if (parsedReplacement.errors.length > 0) {
    throw new PatchError(
      422,
      "JSX_PARSE",
      `组件替换代码解析失败：${parsedReplacement.errors[0].message}`
    )
  }

  const forbiddenMsg = checkSnippetForbiddenNodes(parsedReplacement.program)
  if (forbiddenMsg !== null) {
    throw new PatchError(422, "JSX_TRANSFORM", forbiddenMsg)
  }

  if (parsedReplacement.program.body.length !== 1) {
    throw new PatchError(
      422,
      "COMPONENT_SINGLE_DECLARATION_REQUIRED",
      "组件替换代码必须且只能包含单个顶层函数声明。"
    )
  }

  const replacementFn = parsedReplacement.program.body[0]
  if (replacementFn.type !== "FunctionDeclaration") {
    throw new PatchError(
      422,
      "COMPONENT_FUNCTION_DECLARATION_REQUIRED",
      "组件替换代码必须是一个顶层 function 声明。"
    )
  }

  if (replacementFn.id?.name !== componentName) {
    throw new PatchError(
      422,
      "COMPONENT_NAME_MISMATCH",
      `组件函数名必须保持为 ${componentName}，实际为 ${replacementFn.id?.name ?? "<anonymous>"}。`
    )
  }

  const originalSig = getFunctionSignature(originalFn, target.originalSource)
  const replacementSig = getFunctionSignature(replacementFn, replacementSource)
  if (originalSig !== replacementSig) {
    throw new PatchError(
      422,
      "COMPONENT_SIGNATURE_MISMATCH",
      `组件 ${componentName} 的参数签名发生变化，不允许修改组件入参列表。`
    )
  }

  const safetyMsg = checkComponentSafety(replacementFn)
  if (safetyMsg !== null) {
    throw new PatchError(422, "COMPONENT_UNSAFE_OPERATION", safetyMsg)
  }

  const origStorageKeys = new Set<string>()
  const nextStorageKeys = new Set<string>()
  const origUsesStorage = collectUseAppStateKeys(originalFn, origStorageKeys)
  const nextUsesStorage = collectUseAppStateKeys(replacementFn, nextStorageKeys)
  if (
    (!origUsesStorage && nextUsesStorage) ||
    (origUsesStorage &&
      Array.from(nextStorageKeys).some((k) => !origStorageKeys.has(k)))
  ) {
    throw new PatchError(
      422,
      "COMPONENT_STORAGE_CONTRACT_VIOLATION",
      `组件 ${componentName} 不允许新增或变更外部 useAppState 存储键约定，请清除引用后发起全局修改。`
    )
  }

  if (!originalFn.body || !replacementFn.body) {
    throw new PatchError(
      422,
      "INVALID_COMPONENT_BODY",
      `组件 ${componentName} 缺少有效的函数体。`
    )
  }

  // Preserve the original declaration header byte-for-byte, replacing only the verified body.
  const normalizedReplacement = `${target.originalSource.slice(0, originalFn.body.start)}${replacementSource.slice(replacementFn.body.start, replacementFn.body.end)}`

  const patchedJsx = patchRange(
    baseJsx,
    baseVersionId,
    target,
    normalizedReplacement
  )

  // Verify everything outside [start, end) is preserved byte-for-byte
  if (
    patchedJsx.slice(0, target.start) !== baseJsx.slice(0, target.start) ||
    patchedJsx.slice(target.start + normalizedReplacement.length) !==
      baseJsx.slice(target.end)
  ) {
    throw new PatchError(
      422,
      "OUTSIDE_RANGE_MUTATED",
      "组件补丁超出了目标选区范围。"
    )
  }

  // Re-parse full JSX & enforce all constraints
  const fullValidation = validateFullAppFiles({
    "App.jsx": patchedJsx,
    "styles.css": "",
  })
  if (!fullValidation.ok) {
    throw new PatchError(
      422,
      fullValidation.diagnostic.code,
      fullValidation.diagnostic.message
    )
  }

  return { replacementSource: normalizedReplacement, patchedJsx }
}
