import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import test from "node:test"
import { parseSync } from "oxc-parser"
import {
  applyElementChange,
  PatchError,
  patchRange,
  validateStylePatch,
} from "../src/editor/patch.ts"
import {
  buildElementSelection,
  formatSelectionLabel,
  isSelectionStale,
  requiresAllMatchingConfirmation,
} from "../src/editor/selection.ts"
import {
  MAX_APP_FILE_BYTES,
  validateFullAppFiles,
  verifyAndApplyComponentPatch,
  verifyAndApplyElementPatch,
  verifySelectionOnServer,
} from "../src/editor/validation.ts"
import {
  createInspectorController,
  resolveInspectableElement,
} from "../src/preview/inspector.ts"
import {
  instrumentProgram,
  parseAndInstrument,
  RESERVED_ICON_ATTR,
  RESERVED_NODE_ATTR,
  validateAstConstraints,
} from "../src/preview/instrument.ts"

const BOARD_APP_JSX = readFileSync(
  resolve(process.cwd(), "tests/fixtures/board/App.jsx"),
  "utf8"
)
const BOARD_STYLES_CSS = readFileSync(
  resolve(process.cwd(), "tests/fixtures/board/styles.css"),
  "utf8"
)

function findElementByText(jsx, elementIndex, tag, textSnippet, componentName) {
  const matches = elementIndex.filter((el) => {
    if (el.tag !== tag) return false
    if (componentName && el.componentName !== componentName) return false
    return jsx.slice(el.start, el.end).includes(textSnippet)
  })
  assert.equal(
    matches.length,
    1,
    `Expected exactly 1 <${tag}> containing "${textSnippet}" in ${componentName ?? "any"}, got ${matches.length}`
  )
  return matches[0]
}

test("instrument canonical board App.jsx: component kinds, repeatedContext, and T06 confirmation", () => {
  const resDefault = parseAndInstrument(BOARD_APP_JSX, "v1")
  assert.equal(resDefault.ok, true)
  assert.equal(resDefault.componentIndex.length, 0)

  const resWithComponents = parseAndInstrument(BOARD_APP_JSX, "v1", {
    includeComponents: true,
  })
  assert.equal(resWithComponents.ok, true)

  const cmpByName = new Map(
    resWithComponents.componentIndex.map((c) => [c.name, c])
  )
  assert.equal(cmpByName.get("App")?.kind, "root")
  assert.equal(cmpByName.get("BoardPage")?.kind, "page")
  assert.equal(cmpByName.get("TaskDetailPage")?.kind, "page")
  assert.equal(cmpByName.get("TaskCard")?.kind, "component")
  assert.equal(cmpByName.has("formatNow"), false)
  assert.equal(cmpByName.has("resolveRoute"), false)

  // TaskDetailPage「添加备注」and「返回看板」are single-instance (repeatedContext === false)
  const addNoteBtn = findElementByText(
    BOARD_APP_JSX,
    resDefault.elementIndex,
    "button",
    "添加备注",
    "TaskDetailPage"
  )
  assert.equal(addNoteBtn.repeatedContext, false)
  assert.equal(addNoteBtn.componentName, "TaskDetailPage")
  assert.equal(addNoteBtn.componentId, cmpByName.get("TaskDetailPage")?.id)
  assert.equal(requiresAllMatchingConfirmation(addNoteBtn, 1), false)
  assert.equal(requiresAllMatchingConfirmation(addNoteBtn, 2), true)
  assert.equal(
    formatSelectionLabel(addNoteBtn, "添加备注"),
    "TaskDetailPage › button · 添加备注"
  )

  const backBtn = findElementByText(
    BOARD_APP_JSX,
    resDefault.elementIndex,
    "button",
    "返回看板",
    "TaskDetailPage"
  )
  assert.equal(backBtn.repeatedContext, false)

  // BoardPage top-level button「新建任务」is outside loops (repeatedContext === false)
  const createTaskBtn = findElementByText(
    BOARD_APP_JSX,
    resDefault.elementIndex,
    "button",
    "新建任务",
    "BoardPage"
  )
  assert.equal(createTaskBtn.repeatedContext, false)

  // T06: TaskCard is called inside columnTasks.map(...) -> every element inside TaskCard has repeatedContext === true
  const taskCardElements = resDefault.elementIndex.filter(
    (el) => el.componentName === "TaskCard"
  )
  assert.ok(taskCardElements.length > 0)
  for (const el of taskCardElements) {
    assert.equal(el.repeatedContext, true)
    // Even if DOM only rendered 1 task card (domMatches === 1), confirmation MUST still be required!
    assert.equal(requiresAllMatchingConfirmation(el, 1), true)
  }

  // Instrumented code re-parses cleanly and injects data-node without touching custom components
  const reparsed = parseSync("App.jsx", resDefault.code, {
    lang: "jsx",
    sourceType: "unambiguous",
  })
  assert.equal(reparsed.errors.length, 0)
  assert.ok(
    resDefault.code.includes(`${RESERVED_NODE_ATTR}="${addNoteBtn.id}"`)
  )
  assert.equal(resDefault.code.includes("<TaskCard data-node="), false)
  assert.equal(resDefault.code.includes("<BoardPage data-node="), false)
  assert.equal(resDefault.code.includes("<TaskDetailPage data-node="), false)
})

test("acceptance flow #1: bind「添加备注」, style + plus icon, idempotent icon, then text update", () => {
  const version1 = "ver-1"
  const instrumented1 = parseAndInstrument(BOARD_APP_JSX, version1)
  assert.equal(instrumented1.ok, true)

  const addNoteMapping = findElementByText(
    BOARD_APP_JSX,
    instrumented1.elementIndex,
    "button",
    "添加备注",
    "TaskDetailPage"
  )
  const backBtnMapping = findElementByText(
    BOARD_APP_JSX,
    instrumented1.elementIndex,
    "button",
    "返回看板",
    "TaskDetailPage"
  )
  const originalBackBtnSource = BOARD_APP_JSX.slice(
    backBtnMapping.start,
    backBtnMapping.end
  )

  const selection = buildElementSelection(
    addNoteMapping,
    BOARD_APP_JSX,
    "single"
  )
  assert.equal(isSelectionStale(selection, version1), false)
  assert.equal(isSelectionStale(selection, "ver-2"), true)
  assert.equal(isSelectionStale(selection, null), true)

  const verified = verifySelectionOnServer(BOARD_APP_JSX, version1, selection)
  assert.equal(verified.ok, true)

  // Step 1: apply style + prefixIcon: "plus"
  const step1 = verifyAndApplyElementPatch(
    BOARD_APP_JSX,
    version1,
    verified.target,
    {
      type: "style",
      styles: {
        backgroundColor: "#000000",
        color: "#ffffff",
        borderRadius: 12,
      },
      prefixIcon: "plus",
    }
  )

  assert.ok(step1.replacementJsx.includes('backgroundColor: "#000000"'))
  assert.ok(step1.replacementJsx.includes('color: "#ffffff"'))
  assert.ok(step1.replacementJsx.includes("borderRadius: 12"))
  assert.ok(step1.replacementJsx.includes(`${RESERVED_ICON_ATTR}="plus"`))
  assert.ok(step1.replacementJsx.includes('type="submit"'))
  assert.equal(step1.replacementJsx.includes("disabled"), false)

  //「返回看板」and styles.css untouched byte-for-byte
  assert.equal(
    step1.patchedJsx.slice(backBtnMapping.start, backBtnMapping.end),
    originalBackBtnSource
  )
  assert.equal(
    step1.patchedJsx.slice(0, verified.target.start),
    BOARD_APP_JSX.slice(0, verified.target.start)
  )
  assert.equal(
    step1.patchedJsx.slice(verified.target.start + step1.replacementJsx.length),
    BOARD_APP_JSX.slice(verified.target.end)
  )
  assert.equal(
    validateFullAppFiles({
      "App.jsx": step1.patchedJsx,
      "styles.css": BOARD_STYLES_CSS,
    }).ok,
    true
  )

  // Step 2: Re-instrument patched JSX -> synthetic icon span MUST be skipped from elementIndex
  const version2 = "ver-2"
  const instrumented2 = parseAndInstrument(step1.patchedJsx, version2)
  assert.equal(instrumented2.ok, true)
  const iconIndexed = instrumented2.elementIndex.filter((el) =>
    step1.patchedJsx
      .slice(el.start, el.end)
      .includes(`${RESERVED_ICON_ATTR}="plus"`)
  )
  // Only ancestor elements (button, div, form, etc.) contain the icon text; the <span data-atoms-icon="plus"> itself is NOT indexed or instrumented
  assert.equal(
    iconIndexed.some((el) => el.tag === "span"),
    false
  )
  assert.equal(
    /<span[^>]*data-node=[^>]*data-atoms-icon=/.test(instrumented2.code),
    false
  )
  assert.ok(
    instrumented2.code.includes(
      `<span ${RESERVED_ICON_ATTR}="plus" aria-hidden="true"`
    )
  )

  const addNoteMapping2 = findElementByText(
    step1.patchedJsx,
    instrumented2.elementIndex,
    "button",
    "添加备注",
    "TaskDetailPage"
  )
  const selection2 = buildElementSelection(
    addNoteMapping2,
    step1.patchedJsx,
    "single"
  )
  const verified2 = verifySelectionOnServer(
    step1.patchedJsx,
    version2,
    selection2
  )
  assert.equal(verified2.ok, true)

  // Step 2b: Apply prefixIcon: "plus" a second time -> idempotent, still only ONE data-atoms-icon="plus"
  const step2 = verifyAndApplyElementPatch(
    step1.patchedJsx,
    version2,
    verified2.target,
    {
      type: "style",
      styles: { fontSize: 15 },
      prefixIcon: "plus",
    }
  )
  // Canonical style key order must survive PostgreSQL jsonb key reordering
  const reorderedStep1 = verifyAndApplyElementPatch(
    BOARD_APP_JSX,
    version1,
    verified.target,
    {
      type: "style",
      styles: {
        color: "#ffffff",
        borderRadius: 12,
        backgroundColor: "#000000",
      },
      prefixIcon: "plus",
    }
  )
  assert.equal(reorderedStep1.replacementJsx, step1.replacementJsx)
  const plusMatches =
    step2.replacementJsx.match(/data-atoms-icon="plus"/g) ?? []
  assert.equal(plusMatches.length, 1)
  assert.ok(step2.replacementJsx.includes('backgroundColor: "#000000"'))
  assert.ok(step2.replacementJsx.includes("fontSize: 15"))
  // Verify inline object merge did NOT nest { ...({ ... }) }
  assert.equal(step2.replacementJsx.includes("...("), false)

  // Step 3: Apply type: "text" to change「添加备注」->「保存备注」while preserving plus icon
  const version3 = "ver-3"
  const instrumented3 = parseAndInstrument(step2.patchedJsx, version3)
  assert.equal(instrumented3.ok, true)
  const addNoteMapping3 = findElementByText(
    step2.patchedJsx,
    instrumented3.elementIndex,
    "button",
    "添加备注",
    "TaskDetailPage"
  )
  const selection3 = buildElementSelection(
    addNoteMapping3,
    step2.patchedJsx,
    "single"
  )
  const verified3 = verifySelectionOnServer(
    step2.patchedJsx,
    version3,
    selection3
  )
  assert.equal(verified3.ok, true)

  const step3 = verifyAndApplyElementPatch(
    step2.patchedJsx,
    version3,
    verified3.target,
    {
      type: "text",
      text: "保存备注",
    }
  )

  assert.equal(
    (step3.replacementJsx.match(/data-atoms-icon="plus"/g) ?? []).length,
    1
  )
  assert.ok(step3.replacementJsx.includes("保存备注"))
  assert.equal(step3.replacementJsx.includes("添加备注"), false)
  assert.ok(step3.replacementJsx.includes('type="submit"'))
  assert.equal(step3.replacementJsx.includes("disabled"), false)
})

test("T03: Chinese + Emoji (🚀✨) + CRLF + two identical <button>操作</button> patches only the 2nd", () => {
  const jsx = [
    "function App() {",
    '  const banner = "欢迎使用 🚀✨ 任务系统"',
    "  return (",
    "    <div>",
    "      <h1>{banner}</h1>",
    "      <button>操作</button>",
    "      <button>操作</button>",
    "    </div>",
    "  )",
    "}",
  ].join("\r\n")

  const instrumented = parseAndInstrument(jsx, "v-t03")
  assert.equal(instrumented.ok, true)

  const buttons = instrumented.elementIndex.filter((el) => el.tag === "button")
  assert.equal(buttons.length, 2)
  const [firstBtn, secondBtn] = buttons
  assert.notEqual(firstBtn.id, secondBtn.id)
  assert.equal(jsx.slice(firstBtn.start, firstBtn.end), "<button>操作</button>")
  assert.equal(
    jsx.slice(secondBtn.start, secondBtn.end),
    "<button>操作</button>"
  )

  const selection = buildElementSelection(secondBtn, jsx, "single")
  const verified = verifySelectionOnServer(jsx, "v-t03", selection)
  assert.equal(verified.ok, true)

  const patched = verifyAndApplyElementPatch(jsx, "v-t03", verified.target, {
    type: "style",
    styles: { backgroundColor: "#111827", color: "#ffffff" },
    prefixIcon: "plus",
    text: "确认 🚀✨",
  })

  // First button & all prefix bytes (including CRLF & emojis) untouched byte-for-byte
  assert.equal(
    patched.patchedJsx.slice(0, secondBtn.start),
    jsx.slice(0, secondBtn.start)
  )
  assert.equal(
    patched.patchedJsx.slice(firstBtn.start, firstBtn.end),
    "<button>操作</button>"
  )
  assert.ok(patched.replacementJsx.includes("确认 🚀✨"))
  assert.ok(patched.replacementJsx.includes('data-atoms-icon="plus"'))
  assert.ok(patched.patchedJsx.includes("\r\n"))

  const recheck = parseAndInstrument(patched.patchedJsx, "v-t03-2")
  assert.equal(recheck.ok, true)
})

test("style merging: inline ObjectExpression merge & dynamic style={btnStyle} safe spread wrap", () => {
  const jsx = `function App() {
  const btnStyle = { padding: 10 }
  return (
    <div>
      <button style={{ padding: 8, color: "#111" }}>按钮一</button>
      <button style={btnStyle}>按钮二</button>
      <button style={{}}>按钮三</button>
    </div>
  )
}`

  const inst = parseAndInstrument(jsx, "v-style")
  assert.equal(inst.ok, true)
  const buttons = inst.elementIndex.filter((el) => el.tag === "button")
  assert.equal(buttons.length, 3)

  // 1. Existing inline style={{ padding: 8, color: "#111" }}
  const t1 = verifySelectionOnServer(
    jsx,
    "v-style",
    buildElementSelection(buttons[0], jsx, "single")
  )
  assert.equal(t1.ok, true)
  const p1 = verifyAndApplyElementPatch(jsx, "v-style", t1.target, {
    type: "style",
    styles: { color: "#ffffff", backgroundColor: "#000000", borderRadius: 8 },
  })
  assert.equal(
    p1.replacementJsx,
    '<button style={{ padding: 8, color: "#ffffff", backgroundColor: "#000000", borderRadius: 8 }}>按钮一</button>'
  )

  // 2. Dynamic style={btnStyle} -> safe spread wrap, then second style edit updates in-place without nesting
  const t2 = verifySelectionOnServer(
    jsx,
    "v-style",
    buildElementSelection(buttons[1], jsx, "single")
  )
  assert.equal(t2.ok, true)
  const p2 = verifyAndApplyElementPatch(jsx, "v-style", t2.target, {
    type: "style",
    styles: { backgroundColor: "#2563eb", color: "#ffffff" },
  })
  assert.equal(
    p2.replacementJsx,
    '<button style={{ ...(btnStyle), backgroundColor: "#2563eb", color: "#ffffff" }}>按钮二</button>'
  )

  const inst2 = parseAndInstrument(p2.patchedJsx, "v-style-2")
  assert.equal(inst2.ok, true)
  const btn2Again = findElementByText(
    p2.patchedJsx,
    inst2.elementIndex,
    "button",
    "按钮二"
  )
  const t2b = verifySelectionOnServer(
    p2.patchedJsx,
    "v-style-2",
    buildElementSelection(btn2Again, p2.patchedJsx, "single")
  )
  assert.equal(t2b.ok, true)
  const p2b = verifyAndApplyElementPatch(
    p2.patchedJsx,
    "v-style-2",
    t2b.target,
    {
      type: "style",
      styles: { backgroundColor: "#000000" },
    }
  )
  assert.equal(
    p2b.replacementJsx,
    '<button style={{ ...(btnStyle), backgroundColor: "#000000", color: "#ffffff" }}>按钮二</button>'
  )

  // 3. Empty style={{}}
  const t3 = verifySelectionOnServer(
    jsx,
    "v-style",
    buildElementSelection(buttons[2], jsx, "single")
  )
  assert.equal(t3.ok, true)
  const p3 = verifyAndApplyElementPatch(jsx, "v-style", t3.target, {
    type: "style",
    styles: { fontSize: 16 },
  })
  assert.equal(
    p3.replacementJsx,
    "<button style={{ fontSize: 16 }}>按钮三</button>"
  )
})

test("repeatedContext detection covers multi-call components, transitive components, flatMap, loop statements, and skips fragments/member tags", () => {
  const jsx = `function SharedBadge() {
  return <span>标签</span>
}

function LeafChip() {
  return <em>叶子</em>
}

function RowItem() {
  return (
    <>
      <LeafChip />
      <button>行操作</button>
    </>
  )
}

function App() {
  const list = [1, 2]
  const loopNodes = []
  for (const x of list) {
    loopNodes.push(<p key={x}>循环项</p>)
  }
  return (
    <main>
      <SharedBadge />
      <SharedBadge />
      {list.flatMap(function (n) {
        return [<RowItem key={n} />]
      })}
      {loopNodes}
      <button>唯一按钮</button>
    </main>
  )
}`

  const inst = parseAndInstrument(jsx, "v-rep", { includeComponents: true })
  assert.equal(inst.ok, true)

  const badgeSpan = findElementByText(
    jsx,
    inst.elementIndex,
    "span",
    "标签",
    "SharedBadge"
  )
  assert.equal(badgeSpan.repeatedContext, true)

  const leafEm = findElementByText(
    jsx,
    inst.elementIndex,
    "em",
    "叶子",
    "LeafChip"
  )
  assert.equal(leafEm.repeatedContext, true)

  const rowBtn = findElementByText(
    jsx,
    inst.elementIndex,
    "button",
    "行操作",
    "RowItem"
  )
  assert.equal(rowBtn.repeatedContext, true)

  const loopP = findElementByText(jsx, inst.elementIndex, "p", "循环项", "App")
  assert.equal(loopP.repeatedContext, true)

  const uniqueBtn = findElementByText(
    jsx,
    inst.elementIndex,
    "button",
    "唯一按钮",
    "App"
  )
  assert.equal(uniqueBtn.repeatedContext, false)

  // Fragments are not indexed or given data-node
  assert.equal(inst.code.includes("<>"), true)
  assert.equal(inst.code.includes("< data-node="), false)
})

test("style merging preserves trailing commas and overrides after spread elements", () => {
  const jsx = `function App() {
  const base = { color: "#222" }
  return (
    <div>
      <button style={{ padding: 8, }}>尾逗号</button>
      <button style={{ color: "#111", ...base }}>展开后覆盖</button>
    </div>
  )
}`

  const inst = parseAndInstrument(jsx, "v-spread")
  assert.equal(inst.ok, true)
  const b1 = findElementByText(jsx, inst.elementIndex, "button", "尾逗号")
  const b2 = findElementByText(jsx, inst.elementIndex, "button", "展开后覆盖")

  const p1 = verifyAndApplyElementPatch(
    jsx,
    "v-spread",
    {
      baseVersionId: "v-spread",
      start: b1.start,
      end: b1.end,
      originalSource: jsx.slice(b1.start, b1.end),
    },
    { type: "style", styles: { backgroundColor: "#000000" } }
  )
  assert.equal(
    p1.replacementJsx,
    '<button style={{ padding: 8, backgroundColor: "#000000" }}>尾逗号</button>'
  )

  const p2 = verifyAndApplyElementPatch(
    jsx,
    "v-spread",
    {
      baseVersionId: "v-spread",
      start: b2.start,
      end: b2.end,
      originalSource: jsx.slice(b2.start, b2.end),
    },
    { type: "style", styles: { color: "#ffffff" } }
  )
  assert.equal(
    p2.replacementJsx,
    '<button style={{ color: "#111", ...base, color: "#ffffff" }}>展开后覆盖</button>'
  )
})

test("rejects dynamic text, void elements, unsafe styles, and disabled replace mode with 422", () => {
  const jsx = `function App() {
  const label = "提交"
  return (
    <div>
      <button onClick={function () {}}>{label}</button>
      <input type="text" value="" onChange={function () {}} />
      <button type="button" onClick={function () {}}>静态文本</button>
    </div>
  )
}`

  const inst = parseAndInstrument(jsx, "v-err")
  assert.equal(inst.ok, true)
  const dynamicBtn = findElementByText(
    jsx,
    inst.elementIndex,
    "button",
    "{label}"
  )
  const inputEl = inst.elementIndex.find((el) => el.tag === "input")
  const staticBtn = findElementByText(
    jsx,
    inst.elementIndex,
    "button",
    "静态文本"
  )
  assert.ok(inputEl)

  const dynTarget = {
    baseVersionId: "v-err",
    start: dynamicBtn.start,
    end: dynamicBtn.end,
    originalSource: jsx.slice(dynamicBtn.start, dynamicBtn.end),
  }
  assert.throws(
    () =>
      applyElementChange(jsx, dynTarget, {
        type: "text",
        text: "新文本",
      }),
    (err) => {
      assert.ok(err instanceof PatchError)
      assert.equal(err.status, 422)
      assert.ok(err.message.includes("仅支持修改单一静态文本"))
      return true
    }
  )

  const inputTarget = {
    baseVersionId: "v-err",
    start: inputEl.start,
    end: inputEl.end,
    originalSource: jsx.slice(inputEl.start, inputEl.end),
  }
  assert.throws(
    () =>
      applyElementChange(jsx, inputTarget, {
        type: "style",
        styles: { borderRadius: 8 },
        prefixIcon: "plus",
      }),
    (err) => err instanceof PatchError && err.status === 422
  )
  assert.throws(
    () =>
      applyElementChange(jsx, inputTarget, {
        type: "text",
        text: "hello",
      }),
    (err) => err instanceof PatchError && err.status === 422
  )

  // Invalid style whitelist & bounds
  assert.throws(
    () => validateStylePatch({ position: "fixed" }),
    (err) => err instanceof PatchError && err.status === 422
  )
  assert.throws(
    () => validateStylePatch({ backgroundColor: "url(javascript:alert(1))" }),
    (err) => err instanceof PatchError && err.status === 422
  )
  assert.throws(
    () => validateStylePatch({ borderRadius: -1 }),
    (err) => err instanceof PatchError && err.status === 422
  )
  assert.throws(
    () => validateStylePatch({ borderRadius: 1000 }),
    (err) => err instanceof PatchError && err.status === 422
  )
  assert.throws(
    () => validateStylePatch({ fontSize: 7 }),
    (err) => err instanceof PatchError && err.status === 422
  )
  assert.throws(
    () => validateStylePatch({ fontSize: 97 }),
    (err) => err instanceof PatchError && err.status === 422
  )
  assert.throws(
    () => validateStylePatch({ fontSize: Number.NaN }),
    (err) => err instanceof PatchError && err.status === 422
  )

  const staticTarget = {
    baseVersionId: "v-err",
    start: staticBtn.start,
    end: staticBtn.end,
    originalSource: jsx.slice(staticBtn.start, staticBtn.end),
  }

  // Replace disabled by default
  assert.throws(
    () =>
      applyElementChange(jsx, staticTarget, {
        type: "replace",
        replacementJsx:
          '<button type="button" onClick={function () {}}>替换</button>',
      }),
    (err) =>
      err instanceof PatchError &&
      err.status === 422 &&
      err.code === "REPLACE_DISABLED"
  )

  // Replace enabled: rejects injected `disabled` or altered tag/handler, accepts preserved attributes
  assert.throws(
    () =>
      applyElementChange(
        jsx,
        staticTarget,
        {
          type: "replace",
          replacementJsx:
            '<button type="button" disabled onClick={function () {}}>替换</button>',
        },
        { allowReplace: true }
      ),
    (err) =>
      err instanceof PatchError &&
      err.status === 422 &&
      err.code === "PRESERVED_ATTRIBUTE_CHANGED"
  )
  assert.throws(
    () =>
      applyElementChange(
        jsx,
        staticTarget,
        {
          type: "replace",
          replacementJsx:
            '<div type="button" onClick={function () {}}>替换</div>',
        },
        { allowReplace: true }
      ),
    (err) =>
      err instanceof PatchError &&
      err.status === 422 &&
      err.code === "ROOT_TAG_CHANGED"
  )

  const okReplace = applyElementChange(
    jsx,
    staticTarget,
    {
      type: "replace",
      replacementJsx:
        '<button type="button" className="updated" onClick={function () {}}>替换</button>',
    },
    { allowReplace: true }
  )
  assert.ok(okReplace.patchedJsx.includes('className="updated"'))

  // Special JSX characters in text are safely escaped and remain editable again
  const specialText = applyElementChange(jsx, staticTarget, {
    type: "text",
    text: "A & B <1> {2}",
  })
  assert.ok(specialText.replacementJsx.includes('{"A & B <1> {2}"}'))
  const instSpecial = parseAndInstrument(specialText.patchedJsx, "v-special")
  assert.equal(instSpecial.ok, true)
  const specialBtn = findElementByText(
    specialText.patchedJsx,
    instSpecial.elementIndex,
    "button",
    "A & B"
  )
  const editedAgain = applyElementChange(
    specialText.patchedJsx,
    {
      baseVersionId: "v-special",
      start: specialBtn.start,
      end: specialBtn.end,
      originalSource: specialText.patchedJsx.slice(
        specialBtn.start,
        specialBtn.end
      ),
    },
    { type: "text", text: "恢复普通文本" }
  )
  assert.ok(editedAgain.replacementJsx.includes(">恢复普通文本</button>"))
})

test("patchRange enforces all 9 safety edge checks", () => {
  const jsx = "function App() { return <button>Hi</button> }"
  const start = jsx.indexOf("<button>")
  const end = jsx.indexOf("</button>") + "</button>".length
  const originalSource = jsx.slice(start, end)
  const validTarget = { baseVersionId: "v1", start, end, originalSource }

  // Happy path
  assert.equal(
    patchRange(jsx, "v1", validTarget, "<button>Bye</button>"),
    "function App() { return <button>Bye</button> }"
  )

  const badCases = [
    // 1. Stale version
    () => patchRange(jsx, "v2", validTarget, "<button>X</button>"),
    // 2. Empty currentVersionId
    () => patchRange(jsx, "", validTarget, "<button>X</button>"),
    // 3. Non-integer start (float)
    () =>
      patchRange(
        jsx,
        "v1",
        { ...validTarget, start: start + 0.5 },
        "<button>X</button>"
      ),
    // 4. Non-integer end (NaN)
    () =>
      patchRange(
        jsx,
        "v1",
        { ...validTarget, end: Number.NaN },
        "<button>X</button>"
      ),
    // 5. Negative start
    () =>
      patchRange(
        jsx,
        "v1",
        { ...validTarget, start: -1 },
        "<button>X</button>"
      ),
    // 6. End out of bounds (> jsx.length)
    () =>
      patchRange(
        jsx,
        "v1",
        { ...validTarget, end: jsx.length + 1 },
        "<button>X</button>"
      ),
    // 7. Empty range (start === end)
    () =>
      patchRange(
        jsx,
        "v1",
        { ...validTarget, end: start, originalSource: "" },
        "<button>X</button>"
      ),
    // 8. Swapped range (start > end)
    () =>
      patchRange(
        jsx,
        "v1",
        { ...validTarget, start: end, end: start },
        "<button>X</button>"
      ),
    // 9. originalSource mismatch
    () =>
      patchRange(
        jsx,
        "v1",
        { ...validTarget, originalSource: "<button>No</button>" },
        "<button>X</button>"
      ),
  ]

  for (const fn of badCases) {
    assert.throws(fn, (err) => {
      assert.ok(err instanceof PatchError)
      assert.equal(err.code, "STALE_OR_INVALID_SELECTION")
      assert.match(err.message, /STALE_OR_INVALID_SELECTION/)
      return true
    })
  }
})

test("verifySelectionOnServer rejects stale sourceKey, tampered bounds, unconfirmed repeated element, disabled P1 components, and banned syntax", () => {
  const inst = parseAndInstrument(BOARD_APP_JSX, "v1", {
    includeComponents: true,
  })
  assert.equal(inst.ok, true)

  const addNote = findElementByText(
    BOARD_APP_JSX,
    inst.elementIndex,
    "button",
    "添加备注",
    "TaskDetailPage"
  )
  const validSel = buildElementSelection(addNote, BOARD_APP_JSX, "single")

  // 1. Stale sourceKey
  const stale = verifySelectionOnServer(BOARD_APP_JSX, "v2", validSel)
  assert.equal(stale.ok, false)
  assert.equal(stale.status, 409)

  // 2. Tampered bounds
  const tamperedBounds = verifySelectionOnServer(BOARD_APP_JSX, "v1", {
    ...validSel,
    end: validSel.end - 1,
  })
  assert.equal(tamperedBounds.ok, false)
  assert.equal(tamperedBounds.status, 409)

  // 3. Tampered originalSource
  const tamperedSource = verifySelectionOnServer(BOARD_APP_JSX, "v1", {
    ...validSel,
    originalSource: "<button>tampered</button>",
  })
  assert.equal(tamperedSource.ok, false)
  assert.equal(tamperedSource.status, 409)

  // 4. Unconfirmed repeated element (TaskCard button with scope: "single")
  const taskCardDeleteBtn = findElementByText(
    BOARD_APP_JSX,
    inst.elementIndex,
    "button",
    "删除",
    "TaskCard"
  )
  assert.equal(taskCardDeleteBtn.repeatedContext, true)

  const unconfirmedRepeated = verifySelectionOnServer(
    BOARD_APP_JSX,
    "v1",
    buildElementSelection(taskCardDeleteBtn, BOARD_APP_JSX, "single")
  )
  assert.equal(unconfirmedRepeated.ok, false)
  assert.equal(unconfirmedRepeated.status, 422)

  const confirmedRepeated = verifySelectionOnServer(
    BOARD_APP_JSX,
    "v1",
    buildElementSelection(taskCardDeleteBtn, BOARD_APP_JSX, "all-matching")
  )
  assert.equal(confirmedRepeated.ok, true)

  // 5. Component selection rejected when P1 disabled (never downgrades to global)
  const boardCmp = inst.componentIndex.find((c) => c.name === "BoardPage")
  assert.ok(boardCmp)
  const cmpSelection = {
    kind: "component",
    sourceKey: "v1",
    componentId: boardCmp.id,
    componentName: boardCmp.name,
    start: boardCmp.start,
    end: boardCmp.end,
    originalSource: BOARD_APP_JSX.slice(boardCmp.start, boardCmp.end),
    scope: "all-matching",
  }

  const cmpDisabled = verifySelectionOnServer(BOARD_APP_JSX, "v1", cmpSelection)
  assert.equal(cmpDisabled.ok, false)
  assert.equal(cmpDisabled.status, 400)

  const cmpEnabled = verifySelectionOnServer(
    BOARD_APP_JSX,
    "v1",
    cmpSelection,
    {
      componentsEnabled: true,
    }
  )
  assert.equal(cmpEnabled.ok, true)

  // 6. Banned AST syntax checks
  const bannedSamples = [
    ['import React from "react"\nfunction App() { return <div /> }', "import"],
    ["export default function App() { return <div /> }", "export default"],
    ["export function App() { return <div /> }", "export named"],
    ['function App() { import("./foo"); return <div /> }', "dynamic import"],
    [
      'function App() { return <div data-node="el:0:1" /> }',
      "RESERVED_ATTRIBUTE",
    ],
    [
      "function App() { return <div /> }\nfunction App() { return <span /> }",
      "duplicate App",
    ],
    ["const App = () => <div />", "const App"],
    ["function Helper() { return <div /> }", "missing App"],
    [
      'function App() { return <div /> }\nReactDOM.createRoot(document.getElementById("root")).render(<App />)',
      "ReactDOM.createRoot",
    ],
    [
      'function App() { return <div /> }\ncreateRoot(document.getElementById("root")).render(<App />)',
      "createRoot",
    ],
    [
      'function App() { return <div /> }\nReactDOM.render(<App />, document.getElementById("root"))',
      "ReactDOM.render",
    ],
  ]

  for (const [sample, label] of bannedSamples) {
    const parsed = parseSync("App.jsx", sample, {
      lang: "jsx",
      sourceType: "unambiguous",
    })
    const diag = validateAstConstraints(parsed.program, sample)
    assert.ok(diag !== null, `Expected diagnostic for banned sample: ${label}`)
    assert.equal(diag.code, "JSX_TRANSFORM")
    assert.equal(diag.file, "App.jsx")
    if (label === "RESERVED_ATTRIBUTE") {
      assert.ok(diag.message.includes("RESERVED_ATTRIBUTE"))
      assert.throws(() => instrumentProgram(parsed.program, sample, "v1"))
    }
    if (label === "const App") {
      assert.ok(diag.message.includes("function App()"))
    }

    const fullCheck = validateFullAppFiles({
      "App.jsx": sample,
      "styles.css": "",
    })
    assert.equal(fullCheck.ok, false)
  }

  // File size limit > 128 KiB rejected
  const oversized = `function App() { return <div>${"a".repeat(MAX_APP_FILE_BYTES + 10)}</div> }`
  const sizeCheck = validateFullAppFiles({
    "App.jsx": oversized,
    "styles.css": "",
  })
  assert.equal(sizeCheck.ok, false)
})

test("AST and full app validation reject top-level React and useAppState declarations", () => {
  for (const declaration of [
    "function useAppState() {}",
    "const useAppState = () => []",
    "let { React } = libraries",
    "class useAppState {}",
    "var first = 1, [{ library: React }] = modules",
  ]) {
    const source = `${declaration}\nfunction App() { return <main /> }`
    const files = { "App.jsx": source, "styles.css": "" }
    const { program } = parseSync("App.jsx", source)
    const diagnostic = validateAstConstraints(program, source)
    assert.equal(diagnostic?.code, "JSX_TRANSFORM", declaration)
    assert.equal(diagnostic.column, declaration.search(/React|useAppState/) + 1)
    assert.match(diagnostic.message, /React.*useAppState.*运行时.*localStorage/)
    assert.deepEqual(validateFullAppFiles(files), { ok: false, diagnostic })
  }

  const valid = validateFullAppFiles({
    "App.jsx": `const { React: library } = libraries
      function App() { const useAppState = library.hook; return <main /> }`,
    "styles.css": "",
  })
  assert.equal(valid.ok, true)
})

test("verifyAndApplyComponentPatch accepts valid BoardPage replacement and rejects invalid mutations", () => {
  const inst = parseAndInstrument(BOARD_APP_JSX, "v1", {
    includeComponents: true,
  })
  assert.equal(inst.ok, true)

  const boardCmp = inst.componentIndex.find((c) => c.name === "BoardPage")
  assert.ok(boardCmp)

  const verified = verifySelectionOnServer(
    BOARD_APP_JSX,
    "v1",
    {
      kind: "component",
      sourceKey: "v1",
      componentId: boardCmp.id,
      componentName: "BoardPage",
      start: boardCmp.start,
      end: boardCmp.end,
      originalSource: BOARD_APP_JSX.slice(boardCmp.start, boardCmp.end),
      scope: "all-matching",
    },
    { componentsEnabled: true }
  )
  assert.equal(verified.ok, true)

  // Valid replacement (same name & same destructured params, single-line header)
  const validReplacement = `function BoardPage({ tasks, onCreateTask, onOpenTask, onMoveStatus, onDeleteTask }) {
  return (
    <div className="board-shell">
      <h1>新看板 ({tasks.length})</h1>
      <button type="button" onClick={function () { onCreateTask({ title: "A", description: "", status: "todo", priority: "low" }) }}>快速创建</button>
      {tasks.map(function (t) {
        return <TaskCard key={t.id} task={t} onOpen={onOpenTask} onMoveStatus={onMoveStatus} onDelete={onDeleteTask} />
      })}
    </div>
  )
}`

  const applied = verifyAndApplyComponentPatch(
    BOARD_APP_JSX,
    "v1",
    verified.target,
    "BoardPage",
    validReplacement
  )
  assert.equal(
    applied.patchedJsx.slice(0, boardCmp.start),
    BOARD_APP_JSX.slice(0, boardCmp.start)
  )
  assert.equal(
    applied.patchedJsx.slice(boardCmp.start + applied.replacementSource.length),
    BOARD_APP_JSX.slice(boardCmp.end)
  )
  assert.ok(applied.patchedJsx.includes("新看板"))

  // Reject renamed function
  assert.throws(
    () =>
      verifyAndApplyComponentPatch(
        BOARD_APP_JSX,
        "v1",
        verified.target,
        "BoardPage",
        validReplacement.replace("function BoardPage", "function KanbanPage")
      ),
    (err) => err instanceof PatchError && err.code === "COMPONENT_NAME_MISMATCH"
  )

  // Reject changed parameter signature
  assert.throws(
    () =>
      verifyAndApplyComponentPatch(
        BOARD_APP_JSX,
        "v1",
        verified.target,
        "BoardPage",
        "function BoardPage({ tasks }) { return <div>{tasks.length}</div> }"
      ),
    (err) =>
      err instanceof PatchError && err.code === "COMPONENT_SIGNATURE_MISMATCH"
  )

  // Reject extra top-level declaration
  assert.throws(
    () =>
      verifyAndApplyComponentPatch(
        BOARD_APP_JSX,
        "v1",
        verified.target,
        "BoardPage",
        `const EXTRA = 1\n${validReplacement}`
      ),
    (err) =>
      err instanceof PatchError &&
      err.code === "COMPONENT_SINGLE_DECLARATION_REQUIRED"
  )

  // Reject import statement inside replacement
  assert.throws(
    () =>
      verifyAndApplyComponentPatch(
        BOARD_APP_JSX,
        "v1",
        verified.target,
        "BoardPage",
        `import React from "react"\n${validReplacement}`
      ),
    (err) => err instanceof PatchError && err.status === 422
  )

  // Reject data-node inside replacement
  assert.throws(
    () =>
      verifyAndApplyComponentPatch(
        BOARD_APP_JSX,
        "v1",
        verified.target,
        "BoardPage",
        validReplacement.replace(
          '<div className="board-shell">',
          '<div data-node="el:1:2" className="board-shell">'
        )
      ),
    (err) => err instanceof PatchError && err.status === 422
  )
})

test("inspector controller: resolves button over inner SVG/span, blocks click callbacks, handles Escape and disable", () => {
  class MockElement {
    constructor(tagName, attrs = {}, textContent = "") {
      this.tagName = tagName.toUpperCase()
      this.attrs = new Map(Object.entries(attrs))
      this.textContent = textContent
      this.style = {}
      this.children = []
      this.parentElement = null
      this.isConnected = true
      this.rect = { top: 40, left: 20, width: 120, height: 36 }
    }
    appendChild(child) {
      child.parentElement = this
      child.isConnected = true
      this.children.push(child)
      return child
    }
    remove() {
      this.isConnected = false
      if (this.parentElement) {
        this.parentElement.children = this.parentElement.children.filter(
          (c) => c !== this
        )
      }
    }
    setAttribute(k, v) {
      this.attrs.set(k, String(v))
    }
    getAttribute(k) {
      return this.attrs.get(k) ?? null
    }
    getBoundingClientRect() {
      return this.rect
    }
    matchesSelector(selector) {
      if (selector === "[data-atoms-inspector-overlay]") {
        return this.attrs.has("data-atoms-inspector-overlay")
      }
      if (selector === "button[data-node], a[data-node]") {
        return (
          (this.tagName === "BUTTON" || this.tagName === "A") &&
          this.attrs.has("data-node")
        )
      }
      if (selector === "[data-node]") {
        return this.attrs.has("data-node")
      }
      return false
    }
    closest(selector) {
      let cur = this
      while (cur) {
        if (cur.matchesSelector(selector)) return cur
        cur = cur.parentElement
      }
      return null
    }
  }

  const cardDiv = new MockElement("div", { "data-node": "el:10:200" }, "卡片")
  const btn = new MockElement(
    "button",
    { "data-node": "el:50:120" },
    "  添加备注  "
  )
  const innerSpan = new MockElement("span", { "data-atoms-icon": "plus" }, "+")
  const innerSvg = new MockElement("svg", {}, "")
  cardDiv.appendChild(btn)
  btn.appendChild(innerSpan)
  btn.appendChild(innerSvg)

  // T04: clicking inner SVG or span inside a button resolves to the button
  assert.equal(resolveInspectableElement(innerSvg), btn)
  assert.equal(resolveInspectableElement(innerSpan), btn)
  assert.equal(resolveInspectableElement(cardDiv), cardDiv)

  // Install minimal document/window mocks to exercise createInspectorController
  const docListeners = new Map()
  const winListeners = new Map()
  const body = new MockElement("body")
  body.appendChild(cardDiv)
  const docEl = new MockElement("html")
  docEl.appendChild(body)

  const prevDocument = globalThis.document
  const prevWindow = globalThis.window
  const prevCSS = globalThis.CSS

  globalThis.CSS = { escape: (s) => s }
  globalThis.document = {
    body,
    documentElement: docEl,
    createElement: (tag) => new MockElement(tag),
    querySelector: (sel) => (sel === "body" ? body : null),
    querySelectorAll: (sel) => (sel === '[data-node="el:50:120"]' ? [btn] : []),
    addEventListener: (type, fn, capture) => {
      const key = `${type}:${Boolean(capture)}`
      if (!docListeners.has(key)) docListeners.set(key, new Set())
      docListeners.get(key).add(fn)
    },
    removeEventListener: (type, fn, capture) => {
      const key = `${type}:${Boolean(capture)}`
      docListeners.get(key)?.delete(fn)
    },
  }
  globalThis.window = {
    addEventListener: (type, fn, capture) => {
      const key = `${type}:${Boolean(capture)}`
      if (!winListeners.has(key)) winListeners.set(key, new Set())
      winListeners.get(key).add(fn)
    },
    removeEventListener: (type, fn, capture) => {
      const key = `${type}:${Boolean(capture)}`
      winListeners.get(key)?.delete(fn)
    },
  }

  try {
    const hits = []
    let cleared = 0
    const controller = createInspectorController({
      onSelect: (hit) => hits.push(hit),
      onClear: () => {
        cleared += 1
      },
    })

    assert.equal(controller.isEnabled(), false)
    controller.enable()
    assert.equal(controller.isEnabled(), true)

    // Overlay mounted on body
    const overlay = body.children.find((c) =>
      c.attrs.has("data-atoms-inspector-overlay")
    )
    assert.ok(overlay)
    assert.equal(overlay.style.zIndex, "2147483647")
    assert.equal(overlay.style.pointerEvents, "none")

    // Pointerdown & click are blocked in capture phase
    const makeEvent = (target, extra = {}) => {
      const flags = {
        prevented: false,
        stopped: false,
        immediateStopped: false,
      }
      return {
        target,
        ...extra,
        preventDefault: () => {
          flags.prevented = true
        },
        stopPropagation: () => {
          flags.stopped = true
        },
        stopImmediatePropagation: () => {
          flags.immediateStopped = true
        },
        flags,
      }
    }

    const pdEvent = makeEvent(innerSvg)
    for (const fn of docListeners.get("pointerdown:true") ?? []) fn(pdEvent)
    assert.deepEqual(pdEvent.flags, {
      prevented: true,
      stopped: true,
      immediateStopped: true,
    })

    const clickEvent = makeEvent(innerSvg)
    for (const fn of docListeners.get("click:true") ?? []) fn(clickEvent)
    assert.deepEqual(clickEvent.flags, {
      prevented: true,
      stopped: true,
      immediateStopped: true,
    })
    assert.equal(hits.length, 1)
    assert.deepEqual(hits[0], {
      elementId: "el:50:120",
      tag: "button",
      text: "添加备注",
      rect: { top: 40, left: 20, width: 120, height: 36 },
      matches: 1,
    })

    // Escape clears selection and invokes onClear
    const escEvent = makeEvent(body, { key: "Escape" })
    for (const fn of docListeners.get("keydown:true") ?? []) fn(escEvent)
    assert.equal(cleared, 1)

    // Disable removes all capture listeners and overlay
    controller.disable()
    assert.equal(controller.isEnabled(), false)
    assert.equal(docListeners.get("click:true")?.size ?? 0, 0)
    assert.equal(docListeners.get("pointerdown:true")?.size ?? 0, 0)
    assert.equal(docListeners.get("pointermove:true")?.size ?? 0, 0)
    assert.equal(docListeners.get("keydown:true")?.size ?? 0, 0)
    assert.equal(winListeners.get("resize:true")?.size ?? 0, 0)
    assert.equal(
      body.children.some((c) => c.attrs.has("data-atoms-inspector-overlay")),
      false
    )

    controller.dispose()
    controller.enable()
    assert.equal(controller.isEnabled(), false)
  } finally {
    globalThis.document = prevDocument
    globalThis.window = prevWindow
    globalThis.CSS = prevCSS
  }
})
