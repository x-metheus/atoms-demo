import type { Intent, TargetKind } from "../types/protocol.ts"

export type ReadTool =
  "readApp" | "listComponents" | "readComponent" | "getDiagnostics"
export type WriteTool = "writeApp" | "editElement" | "editComponent"
export type AgentTool = ReadTool | WriteTool
export type ToolPolicy = { reads: ReadTool[]; write: WriteTool | null }

export function toolPolicy(
  intent: Intent,
  targetKind: TargetKind,
  hasVersion: boolean,
  componentsEnabled: boolean,
  readOnly: boolean,
  repair: boolean
): ToolPolicy {
  const none: ToolPolicy = { reads: [], write: null }
  if (targetKind === "component" && !componentsEnabled) return none
  if (!hasVersion && targetKind !== "app") return none
  if (intent === "clarify") return none
  const appReads: ReadTool[] = componentsEnabled
    ? ["listComponents", "readApp"]
    : ["readApp"]
  if (intent === "answer") {
    if (repair || !hasVersion || targetKind === "element") return none
    return {
      reads: targetKind === "component" ? ["readComponent"] : appReads,
      write: null,
    }
  }
  if (readOnly) return none
  if (intent === "create" && hasVersion) return none
  if (intent === "update" && !hasVersion) return none
  const write =
    targetKind === "element"
      ? "editElement"
      : targetKind === "component"
        ? "editComponent"
        : "writeApp"
  if (repair) return { reads: ["getDiagnostics"], write }
  if (intent === "create" || targetKind === "element")
    return { reads: [], write }
  return {
    reads: targetKind === "component" ? ["readComponent"] : appReads,
    write,
  }
}

export function computeActiveTools(
  policy: ToolPolicy,
  calledReads: ReadonlySet<string>,
  hasRequiredSource: boolean
): AgentTool[] {
  const remaining = policy.reads.filter((name) => !calledReads.has(name))
  if (remaining.includes("getDiagnostics")) return ["getDiagnostics"]
  if (policy.write && hasRequiredSource) return [policy.write]
  return remaining
}
