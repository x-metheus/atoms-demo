import {
  AppWindowIcon,
  ChevronDownIcon,
  CodeXmlIcon,
  GitCommitHorizontalIcon,
  MonitorIcon,
  RotateCcwIcon,
} from "lucide-react"
import { useState } from "react"
import { Button } from "@/components/ui/button"
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemHeader,
  ItemMedia,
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
import type { ChatPanelProps, VersionSummary } from "@/types"

const savedAt = new Intl.DateTimeFormat("zh-CN", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "Asia/Shanghai",
})

export type ChatVersion = Pick<
  ChatPanelProps,
  "projectTitle" | "mode" | "onOpenView" | "onRestoreVersion"
> & {
  version: VersionSummary
  label: string
  current: boolean
  busy: boolean
}

export function VersionResult({
  result,
  summary,
}: {
  result: ChatVersion
  summary: string
}) {
  const { version, label, current, projectTitle, mode, onOpenView } = result
  const [open, setOpen] = useState(false)
  return (
    <Item variant="outline" size="sm">
      <ItemContent className="min-w-0 gap-2.5">
        <ItemHeader>
          <ItemTitle className="min-w-0">
            <ItemMedia variant="icon">
              <AppWindowIcon />
            </ItemMedia>
            <span className="truncate" title={projectTitle}>
              {projectTitle}
            </span>
          </ItemTitle>
          <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger render={<Button variant="outline" size="xs" />}>
              <GitCommitHorizontalIcon data-icon="inline-start" />
              <span className="sr-only">
                {current ? "当前版本" : "历史版本"}
              </span>
              {label}
              <ChevronDownIcon data-icon="inline-end" />
            </PopoverTrigger>
            <PopoverContent align="end" className="max-w-(--available-width)">
              <PopoverHeader>
                <PopoverTitle>
                  {current ? "当前版本" : "历史版本"} {label}
                </PopoverTitle>
                <PopoverDescription className="wrap-anywhere">
                  <time dateTime={version.createdAt}>
                    {savedAt.format(new Date(version.createdAt))}
                  </time>
                  <br />
                  {version.id}
                </PopoverDescription>
              </PopoverHeader>
              {!current && (
                <>
                  <p>恢复会将此版本的源码保存为新版本，保留当前应用数据。</p>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={result.busy}
                    onClick={() => {
                      setOpen(false)
                      result.onRestoreVersion(version.id)
                    }}
                  >
                    <RotateCcwIcon data-icon="inline-start" />
                    恢复此版本
                  </Button>
                </>
              )}
            </PopoverContent>
          </Popover>
        </ItemHeader>
        {summary && (
          <ItemDescription className="line-clamp-none wrap-anywhere whitespace-pre-wrap">
            {summary}
          </ItemDescription>
        )}
        {current && (
          <ItemActions className="flex-wrap">
            <Button
              size="sm"
              className={mode === "preview" ? "lg:hidden" : undefined}
              onClick={() => onOpenView("preview")}
            >
              <MonitorIcon data-icon="inline-start" />
              打开预览
            </Button>
            <Button
              size="sm"
              variant="outline"
              className={mode === "code" ? "lg:hidden" : undefined}
              onClick={() => onOpenView("code")}
            >
              <CodeXmlIcon data-icon="inline-start" />
              查看代码
            </Button>
          </ItemActions>
        )}
      </ItemContent>
    </Item>
  )
}
