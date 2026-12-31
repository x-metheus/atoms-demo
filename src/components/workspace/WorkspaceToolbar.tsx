import { Link } from "@tanstack/react-router"
import {
  ArrowLeftIcon,
  CodeXmlIcon,
  ExternalLinkIcon,
  HistoryIcon,
  MonitorIcon,
  MousePointer2Icon,
} from "lucide-react"
import { useState } from "react"
import { AccountMenu } from "@/components/auth/AccountMenu"
import { Badge } from "@/components/ui/badge"
import { Button, buttonVariants } from "@/components/ui/button"
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemTitle,
} from "@/components/ui/item"
import {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from "@/components/ui/popover"
import { Separator } from "@/components/ui/separator"
import { Spinner } from "@/components/ui/spinner"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"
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

const versionDate = new Intl.DateTimeFormat("zh-CN", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "Asia/Shanghai",
})

function VersionHistory({
  versionLabel,
  versions,
  activeVersionId,
  onRestoreVersion,
  isBusy,
}: Pick<
  WorkspaceToolbarProps,
  | "versionLabel"
  | "versions"
  | "activeVersionId"
  | "onRestoreVersion"
  | "isBusy"
>) {
  const [open, setOpen] = useState(false)
  if (!versions?.length || !onRestoreVersion)
    return versionLabel && <Badge variant="outline">{versionLabel}</Badge>

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger render={<Button variant="outline" size="xs" />}>
        <HistoryIcon data-icon="inline-start" />
        <span className="sr-only">版本历史</span>
        {versionLabel}
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="max-h-(--available-height) w-88 max-w-(--available-width)"
      >
        <PopoverHeader>
          <PopoverTitle>版本历史</PopoverTitle>
          <PopoverDescription>
            恢复会将历史源码保存为新版本，保留当前的任务和备注。
          </PopoverDescription>
        </PopoverHeader>
        <Separator />
        <ItemGroup className="max-h-[55dvh] min-h-0 overflow-y-auto">
          {versions.map((version, index) => {
            const current = version.id === activeVersionId
            const label = `v${versions.length - index}`
            return (
              <Item
                key={version.id}
                size="xs"
                variant={current ? "muted" : "default"}
              >
                <ItemContent className="min-w-0">
                  <ItemTitle>
                    {label}
                    {current && <Badge variant="secondary">当前</Badge>}
                  </ItemTitle>
                  <ItemDescription
                    className="wrap-anywhere"
                    title={version.summary}
                  >
                    {version.summary}
                  </ItemDescription>
                  <ItemDescription>
                    <time dateTime={version.createdAt}>
                      {versionDate.format(new Date(version.createdAt))}
                    </time>
                  </ItemDescription>
                </ItemContent>
                {!current && (
                  <ItemActions>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={isBusy}
                      onClick={() => {
                        setOpen(false)
                        onRestoreVersion(version.id)
                      }}
                    >
                      恢复此版本<span className="sr-only"> {label}</span>
                    </Button>
                  </ItemActions>
                )}
              </Item>
            )
          })}
        </ItemGroup>
      </PopoverContent>
    </Popover>
  )
}

export function WorkspaceToolbar({
  user,
  projectId,
  projectTitle,
  mode,
  onModeChange,
  stageStatus,
  hasFiles,
  canSelect,
  ...history
}: WorkspaceToolbarProps) {
  const label = statusLabels[stageStatus]
  return (
    <header className="@container flex min-w-0 flex-wrap items-center gap-2 px-2 py-3 sm:gap-3 sm:px-4">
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
        <VersionHistory {...history} />
      </div>
      <AccountMenu user={user} />
      <div className="flex w-full flex-wrap items-center justify-center gap-2 @4xl:w-auto">
        <div aria-live="polite" className="flex items-center empty:hidden">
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
        {hasFiles ? (
          <Tooltip>
            <TooltipTrigger
              className={buttonVariants({ variant: "outline", size: "sm" })}
              render={
                <Link
                  to="/preview/$id"
                  params={{ id: projectId }}
                  target="_blank"
                  rel="noopener noreferrer"
                  preload={false}
                />
              }
            >
              <ExternalLinkIcon data-icon="inline-start" />
              独立预览
            </TooltipTrigger>
            <TooltipContent>在新标签页打开独立预览</TooltipContent>
          </Tooltip>
        ) : (
          <Button variant="outline" size="sm" disabled>
            <ExternalLinkIcon data-icon="inline-start" />
            独立预览
          </Button>
        )}
      </div>
    </header>
  )
}
