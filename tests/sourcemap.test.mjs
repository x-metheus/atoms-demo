import assert from "node:assert/strict"
import test from "node:test"
import { parseSync } from "oxc-parser"
import { transformSync } from "oxc-transform"
import { instrumentProgram } from "../src/preview/instrument.ts"
import { mapCompiledLocationToOriginal } from "../src/preview/sourcemap.ts"

const original = [
  "function App() {",
  '  const title = "中文 🚀"',
  "",
  "  return <div><button>记录🧭</button><button>{broken}</button></div>",
  "}",
].join("\r\n")
const { program } = parseSync("App.jsx", original)
const { code: instrumented } = instrumentProgram(program, original, "candidate")
const { code, map } = transformSync("App.jsx", instrumented, {
  jsx: { runtime: "classic" },
  target: "es2020",
  sourcemap: true,
})

function position(source, token) {
  const offset = source.indexOf(token)
  assert.ok(offset >= 0)
  const lines = source.slice(0, offset).split("\n")
  return { line: lines.length, column: lines.at(-1).length + 1 }
}

test("Oxc maps compiled JSX back through multiple data-node insertions in UTF-16 with Chinese, emoji and CRLF", () => {
  const { line, column } = position(code, "broken")
  const expected = position(original, "broken")
  assert.equal(map.version, 3)
  assert.notEqual(line, expected.line)
  assert.ok(position(instrumented, "broken").column > expected.column)
  assert.deepEqual(
    mapCompiledLocationToOriginal(map, line, column, instrumented, original),
    expected
  )
})

test("unreliable columns are omitted for generated attributes, missing positions and mismatched source", () => {
  const { line, column } = position(code, "data-node")
  const expected = { line: position(original, "<div>").line }
  assert.deepEqual(
    mapCompiledLocationToOriginal(map, line, column, instrumented, original),
    expected
  )
  const reference = position(code, "broken")
  assert.deepEqual(
    mapCompiledLocationToOriginal(
      map,
      reference.line,
      undefined,
      instrumented,
      original
    ),
    expected
  )
  assert.deepEqual(
    mapCompiledLocationToOriginal(
      map,
      reference.line,
      reference.column,
      instrumented,
      original.replace("broken", "other")
    ),
    expected
  )
  assert.equal(
    mapCompiledLocationToOriginal(null, line, column, instrumented, original),
    null
  )
})
