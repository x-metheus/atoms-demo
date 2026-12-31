import {
  CheckIcon,
  GitCommitHorizontalIcon,
  ListOrderedIcon,
  TriangleAlertIcon,
  WrenchIcon,
} from "lucide-react"
import { memo, type ReactNode } from "react"
import type { AgentTool } from "@/agent/policy"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Bubble, BubbleContent } from "@/components/ui/bubble"
import { Marker, MarkerContent, MarkerIcon } from "@/components/ui/marker"
import {
  Message,
  MessageContent,
  MessageFooter,
  MessageHeader,
} from "@/components/ui/message"
import { Spinner } from "@/components/ui/spinner"
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@/components/ui/trace"
import type {
  MessageStatus,
  PublicMessage,
  PublicMessagePart,
  WorkspaceStageStatus,
} from "@/types"
import { isTerminalStatus } from "./stream"
import { type ChatVersion, VersionResult } from "./VersionResult"

const labels = {
  generating: "生成中",
  repairing: "修复中 1/1",
  pending: "待检查",
  saved: "已保存",
  answered: "已答复",
  failed: "未完成",
  cancelled: "已取消",
} satisfies Record<MessageStatus, string>

type Progress = { label: string; status?: "pending" | "running" | "error" }

function messageProgress(
  status: MessageStatus,
  stage: WorkspaceStageStatus,
  pendingSave: boolean
): Progress {
  if (isTerminalStatus(status)) {
    return {
      label: labels[status],
      status: status === "failed" ? "error" : undefined,
    }
  }
  if (stage === "saving") return { label: "保存中", status: "running" }
  if (pendingSave) return { label: "保存未确认", status: "error" }
  if (stage === "checking") return { label: "检查预览", status: "running" }
  if (stage === "repairing")
    return { label: labels.repairing, status: "running" }
  if (stage === "error") return { label: labels.failed, status: "error" }
  return {
    label: labels[status],
    status: status === "pending" ? "pending" : "running",
  }
}

const toolLabels: Record<string, string> = {
  readApp: "读取当前应用",
  listComponents: "分析组件结构",
  readComponent: "读取目标组件",
  writeApp: "生成应用代码",
  editElement: "修改选中元素",
  editComponent: "更新目标组件",
  getDiagnostics: "分析预览错误",
} satisfies Record<AgentTool, string>

type Tool = Extract<PublicMessagePart, { type: "data-tool" }>["data"]

function ToolLine({ tool, settled }: { tool: Tool; settled: boolean }) {
  const running = tool.state === "running" && !settled
  const failed = tool.state === "error"
  const line = (
    <TraceLine status={running ? "running" : failed ? "error" : undefined}>
      <TraceIcon>
        {running ? (
          <Spinner data-icon="inline-start" />
        ) : tool.state === "done" ? (
          <CheckIcon />
        ) : (
          <WrenchIcon />
        )}
      </TraceIcon>
      <TraceTitle title={tool.toolName}>
        {toolLabels[tool.toolName] ?? tool.toolName}
      </TraceTitle>
      <TraceDescription>
        {running
          ? "执行中"
          : failed
            ? "失败"
            : tool.state === "done"
              ? "已完成"
              : "已停止"}
      </TraceDescription>
    </TraceLine>
  )
  if (!tool.summary?.trim()) return line
  return (
    <TraceCollapsible defaultOpen={tool.state === "done"}>
      <TraceCollapsibleTrigger>{line}</TraceCollapsibleTrigger>
      <TraceCollapsibleContent>{tool.summary}</TraceCollapsibleContent>
    </TraceCollapsible>
  )
}

type ActivityPart = Extract<
  PublicMessagePart,
  { type: "data-plan" | "data-tool" | "data-repair" }
>

function Activity({
  parts,
  status,
  progress,
}: {
  parts: ActivityPart[]
  status: MessageStatus
  progress: Progress
}) {
  const steps = parts.find((part) => part.type === "data-plan")?.data.steps
  const tools = parts.filter((part) => part.type === "data-tool")
  const lines = parts.map((part) => {
    if (part.type === "data-plan") {
      // Plan steps have no tool IDs or individual completion events.
      return part.data.steps.map((step, index) => (
        <TraceLine key={step}>
          <TraceIcon>{index + 1}</TraceIcon>
          <TraceTitle className="wrap-anywhere whitespace-normal">
            {step}
          </TraceTitle>
        </TraceLine>
      ))
    }
    if (part.type === "data-tool") {
      return (
        <ToolLine
          key={part.data.toolCallId}
          tool={part.data}
          settled={isTerminalStatus(status)}
        />
      )
    }
    const running = part.data.state === "repairing" && status === "repairing"
    const failed = part.data.state === "failed" || status === "failed"
    const showOutcome = !running && part.data.state === "repairing"
    return (
      <TraceLine
        key="repair"
        status={running ? "running" : failed ? "error" : undefined}
      >
        <TraceIcon>
          <WrenchIcon />
        </TraceIcon>
        <TraceTitle className="whitespace-normal">
          {showOutcome ? "自动修复 1/1" : part.data.message}
        </TraceTitle>
        {showOutcome && (
          <TraceDescription>
            {status === "saved" ? "已修复" : progress.label}
          </TraceDescription>
        )}
      </TraceLine>
    )
  })
  const counts = []
  if (steps) counts.push(`${steps.length} 步计划`)
  if (tools.length) counts.push(`${tools.length} 次工具调用`)
  const completed = status === "saved" || status === "answered"
  return (
    <TraceCollapsible
      key={completed ? "complete" : "active"}
      defaultOpen={!completed}
    >
      <TraceCollapsibleTrigger>
        <TraceLine className="flex-wrap">
          <TraceIcon>
            <ListOrderedIcon />
          </TraceIcon>
          <TraceTitle>{steps ? "生成过程" : "执行过程"}</TraceTitle>
          {counts.length > 0 && (
            <TraceDescription>{counts.join(" · ")}</TraceDescription>
          )}
        </TraceLine>
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent>
        <Trace>{lines}</Trace>
      </TraceCollapsibleContent>
    </TraceCollapsible>
  )
}

function MessageBody({
  message,
  progress,
  result,
}: {
  message: PublicMessage
  progress: Progress
  result?: ChatVersion
}) {
  const blocks: ReactNode[] = []
  let summary = result?.version.summary.trim() ?? ""
  let activity: ActivityPart[] = []
  function flushActivity() {
    if (activity.length === 0) return
    blocks.push(
      <Activity
        key={`activity-${blocks.length}`}
        parts={activity}
        status={message.status}
        progress={progress}
      />
    )
    activity = []
  }
  const fromUser = message.role === "user"
  for (const part of message.parts) {
    switch (part.type) {
      case "text":
        if (!part.text) break
        // Seed and restore messages repeat the summary, sometimes with a data retention note.
        if (result && part.text.trim().startsWith(summary)) {
          summary = part.text.trim()
          break
        }
        flushActivity()
        blocks.push(
          <Bubble
            key={`text-${blocks.length}`}
            align={fromUser ? "end" : "start"}
            variant={fromUser ? "default" : "ghost"}
          >
            <BubbleContent className="whitespace-pre-wrap">
              {part.text}
            </BubbleContent>
          </Bubble>
        )
        break
      case "data-plan":
        if (part.data.steps.length) activity.push(part)
        break
      case "data-tool":
      case "data-repair":
        activity.push(part)
        break
    }
  }
  flushActivity()
  return (
    <>
      {result && <VersionResult result={result} summary={summary} />}
      {blocks}
    </>
  )
}

export const MessageCard = memo(function MessageCard({
  message,
  result,
  stageStatus = "idle",
  saveError,
  actions,
}: {
  message: PublicMessage
  result?: ChatVersion
  stageStatus?: WorkspaceStageStatus
  saveError?: string
  actions?: ReactNode
}) {
  const fromUser = message.role === "user"
  const progress = messageProgress(message.status, stageStatus, !!saveError)
  const status = message.parts.find((part) => part.type === "data-status")?.data
  const note = status?.status === message.status ? status.message : undefined
  const failed = message.status === "failed"
  const showIssue = !fromUser && (failed || !!saveError)
  const fallbackVersion =
    !result && message.status === "saved" && message.versionId
  return (
    <Message align={fromUser ? "end" : "start"}>
      <MessageContent>
        <MessageHeader className="gap-2">
          {fromUser ? "你" : "Atoms"}
          {!fromUser && (
            <Badge
              variant={
                progress.status === "error" ? "destructive" : "secondary"
              }
            >
              {progress.status === "running" && (
                <Spinner data-icon="inline-start" aria-label="处理中" />
              )}
              {message.status === "saved" && (
                <CheckIcon data-icon="inline-start" />
              )}
              {progress.label}
            </Badge>
          )}
        </MessageHeader>
        <MessageBody message={message} progress={progress} result={result} />
        {showIssue ? (
          <Alert variant={failed ? "destructive" : "default"}>
            <TriangleAlertIcon />
            <AlertTitle>
              {failed ? "本次请求未完成" : "预览检查已通过"}
            </AlertTitle>
            <AlertDescription className="flex flex-col items-start gap-2 wrap-anywhere">
              {saveError || note || status?.reason || "没有保存新版本。"}
              {actions}
            </AlertDescription>
          </Alert>
        ) : note ? (
          <Marker>
            <MarkerContent>{note}</MarkerContent>
          </Marker>
        ) : null}
        {!fromUser && !showIssue && (actions || fallbackVersion) && (
          <MessageFooter className="flex-col items-start gap-2">
            {fallbackVersion && (
              <Marker variant="separator">
                <MarkerIcon>
                  <GitCommitHorizontalIcon />
                </MarkerIcon>
                <MarkerContent title={fallbackVersion}>
                  版本 {fallbackVersion.slice(0, 8)}
                </MarkerContent>
              </Marker>
            )}
            {actions}
          </MessageFooter>
        )}
      </MessageContent>
    </Message>
  )
})
