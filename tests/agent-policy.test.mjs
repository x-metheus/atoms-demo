import assert from "node:assert/strict"
import { it } from "node:test"
import { computeActiveTools, toolPolicy } from "../src/agent/policy.ts"
import { decisionSchema } from "../src/agent/prompts.ts"

it("toolPolicy covers all 192 combinations of intent, target and state", () => {
  const writes = {
    app: "writeApp",
    element: "editElement",
    component: "editComponent",
  }
  let count = 0
  for (const intent of ["create", "update", "answer", "clarify"]) {
    for (const kind of Object.keys(writes)) {
      for (let bits = 0; bits < 16; bits++) {
        const [hasVersion, components, readOnly, repair] = [1, 2, 4, 8].map(
          (bit) => !!(bits & bit)
        )
        const args = [intent, kind, hasVersion, components, readOnly, repair]
        const targetAllowed =
          kind === "app" || (hasVersion && (kind === "element" || components))
        const write =
          targetAllowed &&
          !readOnly &&
          intent === (hasVersion ? "update" : "create")
            ? writes[kind]
            : null
        const reads = []
        if (repair) {
          if (write) reads.push("getDiagnostics")
        } else if (
          targetAllowed &&
          hasVersion &&
          (intent === "answer" || write)
        ) {
          if (kind === "component") reads.push("readComponent")
          if (kind === "app") {
            if (components) reads.push("listComponents")
            reads.push("readApp")
          }
        }
        assert.deepEqual(toolPolicy(...args), { reads, write }, args.join(" "))
        count++
      }
    }
  }
  assert.equal(count, 192)
})

it("activeTools converges to the single bound write and consumes every read once", () => {
  const app = toolPolicy("update", "app", true, true, false, false)
  const called = new Set()
  assert.deepEqual(computeActiveTools(app, called, false), [
    "listComponents",
    "readApp",
  ])
  called.add("listComponents")
  assert.deepEqual(computeActiveTools(app, called, false), ["readApp"])
  called.add("readApp")
  assert.deepEqual(computeActiveTools(app, called, true), ["writeApp"])
  assert.deepEqual(
    computeActiveTools({ ...app, write: null }, called, true),
    []
  )
  const repair = toolPolicy("update", "element", true, false, false, true)
  assert.deepEqual(computeActiveTools(repair, called, true), ["getDiagnostics"])
  called.add("getDiagnostics")
  assert.deepEqual(computeActiveTools(repair, called, true), ["editElement"])
})

it("decisions cannot add permissions, empty plans, oversized steps or extra steps", () => {
  for (const invalid of [
    { intent: "answer", tools: ["writeApp"] },
    { intent: "clarify", question: " " },
    { intent: "create", steps: [] },
    { intent: "update", steps: ["1", "2", "3", "4"] },
    { intent: "create", steps: ["字".repeat(41)] },
  ])
    assert.equal(decisionSchema.safeParse(invalid).success, false)
})
