import { Link } from "@tanstack/react-router"
import {
  ArrowLeftIcon,
  CodeXmlIcon,
  MonitorIcon,
  MousePointer2Icon,
} from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Separator } from "@/components/ui/separator"
import { Spinner } from "@/components/ui/spinner"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import type {
  WorkspaceMode,
  WorkspaceStageStatus,
  WorkspaceToolbarProps,
} from "@/types"

const statusLabels: Record<WorkspaceStageStatus, string | null> = {
  idle: null,
  generating: "生成中",
  checking: "检查预览",
  repairing: "修复中 1/1",
  saving: "保存中",
  saved: "已保存",
  error: "预览异常",
}

export function WorkspaceToolbar({
  projectTitle,
  versionLabel,
  mode,
  onModeChange,
  stageStatus,
  hasFiles,
  canSelect,
}: WorkspaceToolbarProps) {
  const label = statusLabels[stageStatus]
  return (
    <header className="flex min-w-0 flex-wrap items-center gap-3 px-4 py-3">
      <Button
        render={<Link to="/" />}
        nativeButton={false}
        size="sm"
        variant="ghost"
      >
        <ArrowLeftIcon data-icon="inline-start" />
        首页
      </Button>
      <Separator orientation="vertical" />
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <h1 className="truncate text-sm font-medium" title={projectTitle}>
          {projectTitle}
        </h1>
        {versionLabel && <Badge variant="outline">{versionLabel}</Badge>}
      </div>
      <div aria-live="polite" className="flex items-center">
        {label && (
          <Badge
            variant={stageStatus === "error" ? "destructive" : "secondary"}
          >
            {stageStatus !== "saved" && stageStatus !== "error" && (
              <Spinner aria-hidden="true" data-icon="inline-start" />
            )}
            {label}
          </Badge>
        )}
      </div>
      <div className="flex w-full justify-center sm:w-auto">
        <ToggleGroup
          aria-label="工作台视图"
          variant="outline"
          size="sm"
          spacing={0}
          value={[mode]}
          onValueChange={(values) => {
            const next = values[0] as WorkspaceMode | undefined
            if (next) onModeChange(next)
          }}
        >
          <ToggleGroupItem value="preview">
            <MonitorIcon data-icon="inline-start" />
            Preview
          </ToggleGroupItem>
          <ToggleGroupItem value="select" disabled={!canSelect || !hasFiles}>
            <MousePointer2Icon data-icon="inline-start" />
            Select
          </ToggleGroupItem>
          <ToggleGroupItem value="code" disabled={!hasFiles}>
            <CodeXmlIcon data-icon="inline-start" />
            Code
          </ToggleGroupItem>
        </ToggleGroup>
      </div>
    </header>
  )
}
