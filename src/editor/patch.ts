import type {
  Expression,
  JSXAttribute,
  JSXElement,
  JSXOpeningElement,
  Node,
  ObjectExpression,
} from "oxc-parser"
import { parseSync, visitorKeys } from "oxc-parser"
import type { BoundTarget, ElementChange, ElementStylePatch } from "@/types"
import {
  RESERVED_ICON_ATTR,
  RESERVED_NODE_ATTR,
} from "../preview/instrument.ts"

type StyleObjectProperty = Extract<
  ObjectExpression["properties"][number],
  { type: "Property" }
>

const FRAGMENT_PREFIX = "const __el = ("
const FRAGMENT_SUFFIX = ")"
const PLUS_ICON_JSX = `<span ${RESERVED_ICON_ATTR}="plus" aria-hidden="true" style={{ marginRight: 6 }}>+</span>`

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/
const ALLOWED_STYLE_KEYS = new Set<keyof ElementStylePatch>([
  "backgroundColor",
  "color",
  "borderRadius",
  "fontSize",
])

const VOID_HTML_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
])

const PRESERVED_ATTRIBUTES = [
  "onClick",
  "onSubmit",
  "onChange",
  "disabled",
  "type",
  "name",
  "value",
] as const

export class PatchError extends Error {
  readonly status: 400 | 409 | 422
  readonly code: string

  constructor(status: 400 | 409 | 422, code: string, message: string) {
    super(message)
    this.name = "PatchError"
    this.status = status
    this.code = code
  }
}

export function patchRange(
  jsx: string,
  currentVersionId: string,
  target: BoundTarget,
  replacement: string
): string {
  if (
    typeof jsx !== "string" ||
    typeof currentVersionId !== "string" ||
    currentVersionId.length === 0 ||
    typeof replacement !== "string"
  ) {
    throw new PatchError(
      409,
      "STALE_OR_INVALID_SELECTION",
      "STALE_OR_INVALID_SELECTION: Invalid patch parameters."
    )
  }

  if (target.baseVersionId !== currentVersionId) {
    throw new PatchError(
      409,
      "STALE_OR_INVALID_SELECTION",
      "STALE_OR_INVALID_SELECTION: Target baseVersionId does not match current version."
    )
  }

  if (
    !Number.isSafeInteger(target.start) ||
    !Number.isSafeInteger(target.end) ||
    target.start < 0 ||
    target.end > jsx.length ||
    target.start >= target.end
  ) {
    throw new PatchError(
      409,
      "STALE_OR_INVALID_SELECTION",
      "STALE_OR_INVALID_SELECTION: Target range is out of bounds or invalid."
    )
  }

  if (
    typeof target.originalSource !== "string" ||
    target.originalSource.length !== target.end - target.start ||
    jsx.slice(target.start, target.end) !== target.originalSource
  ) {
    throw new PatchError(
      409,
      "STALE_OR_INVALID_SELECTION",
      "STALE_OR_INVALID_SELECTION: Target originalSource does not match current JSX slice."
    )
  }

  return jsx.slice(0, target.start) + replacement + jsx.slice(target.end)
}

export function validateStylePatch(
  styles: ElementStylePatch
): ElementStylePatch {
  const raw: unknown = styles
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new PatchError(
      422,
      "INVALID_STYLE_PATCH",
      "样式补丁必须是一个合法的对象。"
    )
  }

  const record = raw as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (!ALLOWED_STYLE_KEYS.has(key as keyof ElementStylePatch)) {
      throw new PatchError(
        422,
        "INVALID_STYLE_KEY",
        `不允许修改样式属性 "${key}"，仅支持 backgroundColor、color、borderRadius、fontSize。`
      )
    }
  }

  // Emit validated style keys in canonical order so PostgreSQL jsonb key
  // reordering never changes deterministic patch output.
  const validated: ElementStylePatch = {}
  for (const key of ALLOWED_STYLE_KEYS) {
    const value = record[key]
    if (value === undefined) {
      continue
    }

    if (key === "backgroundColor" || key === "color") {
      if (typeof value !== "string" || !HEX_COLOR_RE.test(value)) {
        throw new PatchError(
          422,
          "INVALID_STYLE_VALUE",
          `样式属性 "${key}" 必须是合法的十六进制颜色值（如 #000000）。`
        )
      }
      validated[key] = value
    } else if (key === "borderRadius") {
      if (
        typeof value !== "number" ||
        !Number.isFinite(value) ||
        value < 0 ||
        value > 999
      ) {
        throw new PatchError(
          422,
          "INVALID_STYLE_VALUE",
          '样式属性 "borderRadius" 必须是 0 到 999 之间的有限数字。'
        )
      }
      validated.borderRadius = value
    } else if (key === "fontSize") {
      if (
        typeof value !== "number" ||
        !Number.isFinite(value) ||
        value < 8 ||
        value > 96
      ) {
        throw new PatchError(
          422,
          "INVALID_STYLE_VALUE",
          '样式属性 "fontSize" 必须是 8 到 96 之间的有限数字。'
        )
      }
      validated.fontSize = value
    }
  }

  return validated
}

function unwrapParens(node: Expression): Expression {
  let current: Expression = node
  while (current.type === "ParenthesizedExpression") {
    current = current.expression
  }
  return current
}

type ParsedElementFragment = {
  element: JSXElement
  rootTag: string
  offsetDelta: number
}

function parseElementFragment(
  fragment: string,
  errorCode: string
): ParsedElementFragment {
  const wrapped = FRAGMENT_PREFIX + fragment + FRAGMENT_SUFFIX
  const parsed = parseSync("App.jsx", wrapped, {
    lang: "jsx",
    sourceType: "unambiguous",
  })

  if (parsed.errors.length > 0) {
    throw new PatchError(
      422,
      errorCode,
      `JSX 片段解析失败：${parsed.errors[0].message}`
    )
  }

  if (parsed.program.body.length !== 1) {
    throw new PatchError(
      422,
      errorCode,
      "JSX 片段必须且只能包含单个根 JSX 元素。"
    )
  }

  const stmt = parsed.program.body[0]
  if (
    stmt.type !== "VariableDeclaration" ||
    stmt.declarations.length !== 1 ||
    stmt.declarations[0].init === null
  ) {
    throw new PatchError(422, errorCode, "JSX 片段必须解析为单个 JSX 元素。")
  }

  const unwrapped = unwrapParens(stmt.declarations[0].init)
  if (unwrapped.type !== "JSXElement") {
    throw new PatchError(
      422,
      errorCode,
      "目标节点必须是单个 JSX 元素，不支持 Fragment 或表达式。"
    )
  }

  if (unwrapped.openingElement.name.type !== "JSXIdentifier") {
    throw new PatchError(
      422,
      errorCode,
      "仅支持标准标签名（JSXIdentifier）的原生 JSX 元素。"
    )
  }

  const offsetDelta = FRAGMENT_PREFIX.length
  const elStart = unwrapped.start - offsetDelta
  const elEnd = unwrapped.end - offsetDelta
  if (
    fragment.slice(0, elStart).trim().length !== 0 ||
    fragment.slice(elEnd).trim().length !== 0
  ) {
    throw new PatchError(422, errorCode, "JSX 片段前后存在多余代码。")
  }

  return {
    element: unwrapped,
    rootTag: unwrapped.openingElement.name.name,
    offsetDelta,
  }
}

function isVoidOrSelfClosing(element: JSXElement, rootTag: string): boolean {
  return (
    element.openingElement.selfClosing ||
    element.closingElement === null ||
    VOID_HTML_TAGS.has(rootTag)
  )
}

function findJsxAttribute(
  openingElement: JSXOpeningElement,
  name: string
): JSXAttribute | null {
  let matched: JSXAttribute | null = null
  for (const attr of openingElement.attributes) {
    if (
      attr.type === "JSXAttribute" &&
      attr.name.type === "JSXIdentifier" &&
      attr.name.name === name
    ) {
      matched = attr
    }
  }
  return matched
}

function getStaticAttrStringValue(attr: JSXAttribute): string | null {
  if (attr.value === null) {
    return null
  }
  if (attr.value.type === "Literal" && typeof attr.value.value === "string") {
    return attr.value.value
  }
  if (
    attr.value.type === "JSXExpressionContainer" &&
    attr.value.expression.type !== "JSXEmptyExpression"
  ) {
    const inner = unwrapParens(attr.value.expression)
    if (inner.type === "Literal" && typeof inner.value === "string") {
      return inner.value
    }
  }
  return null
}

function hasSyntheticIconAttr(
  openingElement: JSXOpeningElement,
  expectedValue?: string
): boolean {
  const attr = findJsxAttribute(openingElement, RESERVED_ICON_ATTR)
  if (attr === null) {
    return false
  }
  if (expectedValue === undefined) {
    return true
  }
  return getStaticAttrStringValue(attr) === expectedValue
}

function hasDirectIconChild(element: JSXElement, iconValue: string): boolean {
  for (const child of element.children) {
    if (
      child.type === "JSXElement" &&
      hasSyntheticIconAttr(child.openingElement, iconValue)
    ) {
      return true
    }
  }
  return false
}

function formatStyleValue(value: string | number): string {
  return typeof value === "string" ? JSON.stringify(value) : String(value)
}

function formatStyleEntries(styles: ElementStylePatch): Array<string> {
  const result: Array<string> = []
  for (const [key, value] of Object.entries(
    styles as Record<string, unknown>
  )) {
    if (typeof value === "string" || typeof value === "number") {
      result.push(`${key}: ${formatStyleValue(value)}`)
    }
  }
  return result
}

function getObjectPropertyKeyName(prop: StyleObjectProperty): string | null {
  if (prop.computed) {
    return null
  }
  if (prop.key.type === "Identifier") {
    return prop.key.name
  }
  if (prop.key.type === "Literal" && typeof prop.key.value === "string") {
    return prop.key.value
  }
  return null
}

type TextEdit = {
  start: number
  end: number
  text: string
}

function buildStyleEdits(
  fragment: string,
  openingElement: JSXOpeningElement,
  offsetDelta: number,
  styles: ElementStylePatch
): Array<TextEdit> {
  const styleEntries = Object.entries(styles as Record<string, unknown>).filter(
    (entry): entry is [string, string | number] =>
      typeof entry[1] === "string" || typeof entry[1] === "number"
  )
  if (styleEntries.length === 0) {
    return []
  }

  const formattedAll = formatStyleEntries(styles)
  const existingStyleAttr = findJsxAttribute(openingElement, "style")

  // Case 1: No existing style attribute
  if (existingStyleAttr === null) {
    const attrs = openingElement.attributes
    const insertOffset =
      attrs.length > 0
        ? attrs[attrs.length - 1].end - offsetDelta
        : openingElement.name.end - offsetDelta
    return [
      {
        start: insertOffset,
        end: insertOffset,
        text: ` style={{ ${formattedAll.join(", ")} }}`,
      },
    ]
  }

  // Case 2 / 3: Existing style attribute
  if (
    existingStyleAttr.value?.type !== "JSXExpressionContainer" ||
    existingStyleAttr.value.expression.type === "JSXEmptyExpression"
  ) {
    throw new PatchError(
      422,
      "INVALID_EXISTING_STYLE",
      "目标元素的 style 属性不是有效的 JSX 表达式，无法自动合并样式。"
    )
  }

  const styleExpr = unwrapParens(existingStyleAttr.value.expression)

  // Case 2: Inline ObjectExpression style={{ ... }}
  if (styleExpr.type === "ObjectExpression") {
    return buildObjectStyleMergeEdits(
      fragment,
      styleExpr,
      offsetDelta,
      styleEntries
    )
  }

  // Case 3: Dynamic expression style={expr}
  const exprStart = styleExpr.start - offsetDelta
  const exprEnd = styleExpr.end - offsetDelta
  const exprSource = fragment.slice(exprStart, exprEnd).trim()
  const attrValStart = existingStyleAttr.value.start - offsetDelta
  const attrValEnd = existingStyleAttr.value.end - offsetDelta
  return [
    {
      start: attrValStart,
      end: attrValEnd,
      text: `{{ ...(${exprSource}), ${formattedAll.join(", ")} }}`,
    },
  ]
}

function buildObjectStyleMergeEdits(
  fragment: string,
  objExpr: ObjectExpression,
  offsetDelta: number,
  styleEntries: Array<[string, string | number]>
): Array<TextEdit> {
  const objStart = objExpr.start - offsetDelta
  const objEnd = objExpr.end - offsetDelta

  if (objExpr.properties.length === 0) {
    const entriesText = styleEntries
      .map(([k, v]) => `${k}: ${formatStyleValue(v)}`)
      .join(", ")
    return [
      {
        start: objStart,
        end: objEnd,
        text: `{ ${entriesText} }`,
      },
    ]
  }

  // Track last spread index so overrides after a spread are appended cleanly
  let lastSpreadIndex = -1
  for (let i = 0; i < objExpr.properties.length; i++) {
    if (objExpr.properties[i].type === "SpreadElement") {
      lastSpreadIndex = i
    }
  }

  const matchingPropByKey = new Map<string, StyleObjectProperty>()
  for (let i = 0; i < objExpr.properties.length; i++) {
    const prop = objExpr.properties[i]
    if (
      prop.type === "Property" &&
      prop.kind === "init" &&
      !prop.method &&
      i > lastSpreadIndex
    ) {
      const keyName = getObjectPropertyKeyName(prop)
      if (keyName !== null) {
        matchingPropByKey.set(keyName, prop)
      }
    }
  }

  const edits: Array<TextEdit> = []
  const toAppend: Array<string> = []

  for (const [key, value] of styleEntries) {
    const formatted = `${key}: ${formatStyleValue(value)}`
    const existingProp = matchingPropByKey.get(key)
    if (existingProp !== undefined) {
      edits.push({
        start: existingProp.start - offsetDelta,
        end: existingProp.end - offsetDelta,
        text: formatted,
      })
    } else {
      toAppend.push(formatted)
    }
  }

  if (toAppend.length > 0) {
    const lastProp = objExpr.properties[objExpr.properties.length - 1]
    const lastPropEnd = lastProp.end - offsetDelta
    const betweenLastAndClose = fragment.slice(lastPropEnd, objEnd - 1)
    const commaIdx = betweenLastAndClose.indexOf(",")

    if (commaIdx !== -1) {
      const afterCommaOffset = lastPropEnd + commaIdx + 1
      edits.push({
        start: afterCommaOffset,
        end: afterCommaOffset,
        text: ` ${toAppend.join(", ")}`,
      })
    } else {
      edits.push({
        start: lastPropEnd,
        end: lastPropEnd,
        text: `, ${toAppend.join(", ")}`,
      })
    }
  }

  return edits
}

function formatJsxText(rawText: string): string {
  const trimmed = rawText.trim()
  if (/[{}<>&\r\n]/.test(trimmed)) {
    return `{${JSON.stringify(trimmed)}}`
  }
  return trimmed
}

function buildTextEdit(
  fragment: string,
  element: JSXElement,
  rootTag: string,
  offsetDelta: number,
  nextText: string
): TextEdit {
  if (typeof nextText !== "string" || nextText.trim().length === 0) {
    throw new PatchError(
      422,
      "INVALID_TEXT_VALUE",
      "修改后的文本内容不能为空。"
    )
  }

  if (isVoidOrSelfClosing(element, rootTag)) {
    throw new PatchError(
      422,
      "VOID_ELEMENT_UNSUPPORTED",
      `元素 <${rootTag} /> 为空元素或自闭合元素，不支持修改文本内容。`
    )
  }

  const meaningfulChildren = element.children.filter((child) => {
    if (
      child.type === "JSXElement" &&
      hasSyntheticIconAttr(child.openingElement)
    ) {
      return false
    }
    if (child.type === "JSXText" && child.value.trim().length === 0) {
      return false
    }
    if (
      child.type === "JSXExpressionContainer" &&
      child.expression.type === "JSXEmptyExpression"
    ) {
      return false
    }
    return true
  })

  if (meaningfulChildren.length !== 1) {
    throw new PatchError(
      422,
      "DYNAMIC_OR_COMPLEX_TEXT",
      "仅支持修改单一静态文本，动态内容请使用普通对话"
    )
  }

  const onlyChild = meaningfulChildren[0]
  const formatted = formatJsxText(nextText)

  if (onlyChild.type === "JSXText") {
    const start = onlyChild.start - offsetDelta
    const end = onlyChild.end - offsetDelta
    const rawSlice = fragment.slice(start, end)
    const leadingLen = rawSlice.length - rawSlice.trimStart().length
    const trailingLen = rawSlice.length - rawSlice.trimEnd().length
    return {
      start: start + leadingLen,
      end: end - trailingLen,
      text: formatted,
    }
  }

  if (
    onlyChild.type === "JSXExpressionContainer" &&
    onlyChild.expression.type !== "JSXEmptyExpression"
  ) {
    const expr = unwrapParens(onlyChild.expression)
    const isStaticStringLiteral =
      expr.type === "Literal" && typeof expr.value === "string"
    const isStaticTemplate =
      expr.type === "TemplateLiteral" && expr.expressions.length === 0

    if (isStaticStringLiteral || isStaticTemplate) {
      return {
        start: onlyChild.start - offsetDelta,
        end: onlyChild.end - offsetDelta,
        text: formatted,
      }
    }
  }

  throw new PatchError(
    422,
    "DYNAMIC_OR_COMPLEX_TEXT",
    "仅支持修改单一静态文本，动态内容请使用普通对话"
  )
}

function applyTextEdits(source: string, edits: Array<TextEdit>): string {
  // Sort descending by start, and for identical start, apply non-empty replacements before zero-length insertions
  const sorted = [...edits].sort((a, b) => {
    if (b.start !== a.start) {
      return b.start - a.start
    }
    return b.end - a.end
  })

  let result = source
  let lastStart = Number.POSITIVE_INFINITY
  for (const edit of sorted) {
    if (edit.end > lastStart) {
      throw new PatchError(
        422,
        "OVERLAPPING_EDITS",
        "检测到重叠的源码补丁区间，已拒绝应用。"
      )
    }
    result = result.slice(0, edit.start) + edit.text + result.slice(edit.end)
    lastStart = edit.start
  }
  return result
}

function normalizeAttrSignature(
  openingElement: JSXOpeningElement,
  source: string,
  offsetDelta: number
): Map<string, string> {
  const map = new Map<string, string>()
  for (const attrName of PRESERVED_ATTRIBUTES) {
    const attr = findJsxAttribute(openingElement, attrName)
    if (attr === null) {
      continue
    }
    if (attr.value === null) {
      map.set(attrName, "__BOOLEAN_TRUE__")
    } else {
      const raw = source
        .slice(attr.value.start - offsetDelta, attr.value.end - offsetDelta)
        .replace(/\s+/g, " ")
        .trim()
      map.set(attrName, raw)
    }
  }
  return map
}

function containsReservedNodeAttr(node: Node): boolean {
  if (
    node.type === "JSXOpeningElement" &&
    findJsxAttribute(node, RESERVED_NODE_ATTR) !== null
  ) {
    return true
  }
  const keys = (visitorKeys as Record<string, Array<string> | undefined>)[
    node.type
  ]
  if (!keys) {
    return false
  }
  const record = node as unknown as Record<string, unknown>
  for (const key of keys) {
    const child = record[key]
    if (Array.isArray(child)) {
      for (const item of child) {
        if (
          typeof item === "object" &&
          item !== null &&
          "type" in item &&
          containsReservedNodeAttr(item as Node)
        ) {
          return true
        }
      }
    } else if (
      typeof child === "object" &&
      child !== null &&
      "type" in child &&
      containsReservedNodeAttr(child as Node)
    ) {
      return true
    }
  }
  return false
}

function findElementAtExactSpan(
  root: Node,
  start: number,
  end: number
): JSXElement | null {
  if (root.type === "JSXElement" && root.start === start && root.end === end) {
    return root
  }
  if (root.start > start || root.end < end) {
    return null
  }
  const keys = (visitorKeys as Record<string, Array<string> | undefined>)[
    root.type
  ]
  if (!keys) {
    return null
  }
  const record = root as unknown as Record<string, unknown>
  for (const key of keys) {
    const child = record[key]
    if (Array.isArray(child)) {
      for (const item of child) {
        if (typeof item === "object" && item !== null && "type" in item) {
          const found = findElementAtExactSpan(item as Node, start, end)
          if (found !== null) {
            return found
          }
        }
      }
    } else if (typeof child === "object" && child !== null && "type" in child) {
      const found = findElementAtExactSpan(child as Node, start, end)
      if (found !== null) {
        return found
      }
    }
  }
  return null
}

function assertPreservedInvariants(
  originalOpening: JSXOpeningElement,
  originalTag: string,
  originalSource: string,
  originalOffsetDelta: number,
  patchedOpening: JSXOpeningElement,
  patchedTag: string,
  patchedSource: string,
  patchedOffsetDelta: number
): void {
  if (originalTag !== patchedTag) {
    throw new PatchError(
      422,
      "ROOT_TAG_CHANGED",
      `禁止修改根元素标签名（预期 <${originalTag}>，实际 <${patchedTag}>）。`
    )
  }

  const beforeAttrs = normalizeAttrSignature(
    originalOpening,
    originalSource,
    originalOffsetDelta
  )
  const afterAttrs = normalizeAttrSignature(
    patchedOpening,
    patchedSource,
    patchedOffsetDelta
  )

  for (const attrName of PRESERVED_ATTRIBUTES) {
    const beforeVal = beforeAttrs.get(attrName)
    const afterVal = afterAttrs.get(attrName)
    if (beforeVal !== afterVal) {
      throw new PatchError(
        422,
        "PRESERVED_ATTRIBUTE_CHANGED",
        `不允许新增、移除或修改受保护属性 "${attrName}"。`
      )
    }
  }
}

export function applyElementChange(
  jsx: string,
  target: BoundTarget,
  change: ElementChange,
  options?: { allowReplace?: boolean }
): { replacementJsx: string; patchedJsx: string } {
  // Validate target slice consistency upfront
  patchRange(jsx, target.baseVersionId, target, target.originalSource)

  const parsedOriginal = parseElementFragment(
    target.originalSource,
    "INVALID_TARGET_FRAGMENT"
  )

  let replacementJsx: string

  if (change.type === "style") {
    const validatedStyles = validateStylePatch(change.styles)
    const edits: Array<TextEdit> = []

    edits.push(
      ...buildStyleEdits(
        target.originalSource,
        parsedOriginal.element.openingElement,
        parsedOriginal.offsetDelta,
        validatedStyles
      )
    )

    if (change.prefixIcon !== undefined) {
      const iconKind: string = change.prefixIcon
      if (iconKind !== "plus") {
        throw new PatchError(
          422,
          "INVALID_PREFIX_ICON",
          `不支持的前置图标类型 "${iconKind}"。`
        )
      }
      if (isVoidOrSelfClosing(parsedOriginal.element, parsedOriginal.rootTag)) {
        throw new PatchError(
          422,
          "VOID_ELEMENT_UNSUPPORTED",
          `元素 <${parsedOriginal.rootTag} /> 为空元素或自闭合元素，不支持插入前置图标。`
        )
      }
      if (!hasDirectIconChild(parsedOriginal.element, "plus")) {
        const iconInsertPos =
          parsedOriginal.element.openingElement.end - parsedOriginal.offsetDelta
        edits.push({
          start: iconInsertPos,
          end: iconInsertPos,
          text: PLUS_ICON_JSX,
        })
      }
    }

    if (change.text !== undefined) {
      edits.push(
        buildTextEdit(
          target.originalSource,
          parsedOriginal.element,
          parsedOriginal.rootTag,
          parsedOriginal.offsetDelta,
          change.text
        )
      )
    }

    if (
      edits.length === 0 &&
      change.prefixIcon === undefined &&
      change.text === undefined
    ) {
      throw new PatchError(
        422,
        "EMPTY_STYLE_CHANGE",
        "样式修改请求未包含任何有效变更。"
      )
    }

    replacementJsx = applyTextEdits(target.originalSource, edits)
  } else if (change.type === "text") {
    const textEdit = buildTextEdit(
      target.originalSource,
      parsedOriginal.element,
      parsedOriginal.rootTag,
      parsedOriginal.offsetDelta,
      change.text
    )
    replacementJsx = applyTextEdits(target.originalSource, [textEdit])
  } else {
    const changeType: string = change.type
    if (changeType !== "replace") {
      throw new PatchError(422, "INVALID_CHANGE_TYPE", "不支持的元素修改类型。")
    }
    if (!options?.allowReplace) {
      throw new PatchError(
        422,
        "REPLACE_DISABLED",
        "直接替换 JSX 片段功能已禁用，请使用 style 或 text 局部修改。"
      )
    }
    if (
      typeof change.replacementJsx !== "string" ||
      change.replacementJsx.trim().length === 0
    ) {
      throw new PatchError(
        422,
        "INVALID_REPLACEMENT_JSX",
        "替换 JSX 片段不能为空。"
      )
    }
    const parsedReplacement = parseElementFragment(
      change.replacementJsx,
      "INVALID_REPLACEMENT_JSX"
    )
    if (containsReservedNodeAttr(parsedReplacement.element)) {
      throw new PatchError(
        422,
        "RESERVED_ATTRIBUTE",
        `替换 JSX 中禁止包含保留属性 "${RESERVED_NODE_ATTR}"。`
      )
    }
    assertPreservedInvariants(
      parsedOriginal.element.openingElement,
      parsedOriginal.rootTag,
      target.originalSource,
      parsedOriginal.offsetDelta,
      parsedReplacement.element.openingElement,
      parsedReplacement.rootTag,
      change.replacementJsx,
      parsedReplacement.offsetDelta
    )
    replacementJsx = change.replacementJsx
  }

  // Apply range patch cleanly
  const patchedJsx = patchRange(
    jsx,
    target.baseVersionId,
    target,
    replacementJsx
  )

  // Post-patch byte-for-byte prefix & suffix invariants
  if (
    patchedJsx.slice(0, target.start) !== jsx.slice(0, target.start) ||
    patchedJsx.slice(target.start + replacementJsx.length) !==
      jsx.slice(target.end)
  ) {
    throw new PatchError(
      422,
      "OUTSIDE_RANGE_MUTATED",
      "补丁修改超出了目标选区范围。"
    )
  }

  // Re-parse full patchedJsx and verify AST + preserved attributes in-place
  const reparsedFull = parseSync("App.jsx", patchedJsx, {
    lang: "jsx",
    sourceType: "unambiguous",
  })
  if (reparsedFull.errors.length > 0) {
    throw new PatchError(
      422,
      "POST_PATCH_PARSE_FAILED",
      `补丁应用后源码解析失败：${reparsedFull.errors[0].message}`
    )
  }

  const trimmedStartOffset =
    replacementJsx.length - replacementJsx.trimStart().length
  const trimmedEndOffset =
    replacementJsx.length - replacementJsx.trimEnd().length
  const patchedElement = findElementAtExactSpan(
    reparsedFull.program,
    target.start + trimmedStartOffset,
    target.start + replacementJsx.length - trimmedEndOffset
  )

  if (
    patchedElement === null ||
    patchedElement.openingElement.name.type !== "JSXIdentifier"
  ) {
    throw new PatchError(
      422,
      "POST_PATCH_ELEMENT_MISSING",
      "补丁应用后未能在目标偏移位置定位到合法的根 JSX 元素。"
    )
  }

  assertPreservedInvariants(
    parsedOriginal.element.openingElement,
    parsedOriginal.rootTag,
    target.originalSource,
    parsedOriginal.offsetDelta,
    patchedElement.openingElement,
    patchedElement.openingElement.name.name,
    patchedJsx,
    0
  )

  return { replacementJsx, patchedJsx }
}
