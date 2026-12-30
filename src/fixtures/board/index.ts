import boardAppJsx from "./App.jsx?raw"
import boardStylesCss from "./styles.css?raw"
import type { SeedDefinition, SeedId } from "@/types"

export const BOARD_SEED: SeedDefinition = {
  id: "board",
  title: "项目任务看板（预置示例）",
  summary: "包含三栏任务看板、任务详情页与备注记录的完整双视图示例。",
  prompt:
    "创建三栏任务看板，允许新增、删除、切换状态。点击任务进入详情，能添加备注和返回看板。",
  files: {
    "App.jsx": boardAppJsx,
    "styles.css": boardStylesCss,
  },
}

export const SEEDS: Record<SeedId, SeedDefinition> = {
  board: BOARD_SEED,
}

export function getSeed(seedId: string): SeedDefinition | null {
  if (seedId === "board") {
    return BOARD_SEED
  }
  return null
}

export { boardAppJsx, boardStylesCss }
