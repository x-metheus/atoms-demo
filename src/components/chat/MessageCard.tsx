import {
  CheckIcon,
  GitCommitHorizontalIcon,
  ListOrderedIcon,
  TriangleAlertIcon,
  WrenchIcon,
} from "lucide-react"
import { memo, type ReactNode } from "react"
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
      <TraceTitle>{tool.toolName}</TraceTitle>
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

function Plan({
  steps,
  message,
  progress,
}: {
  steps: string[]
  message: PublicMessage
  progress: Progress
}) {
  // Goals have no tool IDs. Only the plan as a whole has observable progress.
  const waiting =
    message.status === "generating" &&
    progress.status === "running" &&
    !message.parts.some((part) => part.type === "data-tool")
  return (
    <TraceCollapsible defaultOpen>
      <TraceCollapsibleTrigger>
        <TraceLine status={waiting ? "pending" : progress.status}>
          <TraceIcon>
            <ListOrderedIcon />
          </TraceIcon>
          <TraceTitle>计划 · {steps.length} 步</TraceTitle>
          <TraceDescription>
            {waiting ? "待执行" : progress.label}
          </TraceDescription>
        </TraceLine>
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent>
        <Trace>
          {steps.map((step, index) => (
            <TraceLine key={step} status={waiting ? "pending" : undefined}>
              <TraceIcon>{index + 1}</TraceIcon>
              <TraceTitle className="whitespace-normal">{step}</TraceTitle>
            </TraceLine>
          ))}
        </Trace>
      </TraceCollapsibleContent>
    </TraceCollapsible>
  )
}

function MessageBody({
  message,
  progress,
}: {
  message: PublicMessage
  progress: Progress
}) {
  const blocks: ReactNode[] = []
  let activity: ReactNode[] = []
  function flushActivity() {
    if (activity.length === 0) return
    blocks.push(<Trace key={`activity-${blocks.length}`}>{activity}</Trace>)
    activity = []
  }
  const fromUser = message.role === "user"
  for (const part of message.parts) {
    switch (part.type) {
      case "text":
        if (!part.text) break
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
        if (part.data.steps.length) {
          activity.push(
            <Plan
              key="plan"
              steps={part.data.steps}
              message={message}
              progress={progress}
            />
          )
        }
        break
      case "data-tool":
        activity.push(
          <ToolLine
            key={`tool-${part.data.toolCallId}`}
            tool={part.data}
            settled={isTerminalStatus(message.status)}
          />
        )
        break
      case "data-repair": {
        const running =
          part.data.state === "repairing" && message.status === "repairing"
        const failed =
          part.data.state === "failed" || message.status === "failed"
        const title =
          running || part.data.state !== "repairing"
            ? part.data.message
            : "自动修复 1/1"
        activity.push(
          <TraceLine
            key="repair"
            status={running ? "running" : failed ? "error" : undefined}
          >
            <TraceIcon>
              <WrenchIcon />
            </TraceIcon>
            <TraceTitle className="whitespace-normal">{title}</TraceTitle>
            {!running && (
              <TraceDescription>
                {message.status === "saved" ? "已修复" : progress.label}
              </TraceDescription>
            )}
          </TraceLine>
        )
        break
      }
    }
  }
  flushActivity()
  return blocks
}

export const MessageCard = memo(function MessageCard({
  message,
  stageStatus = "idle",
  pendingSave = false,
  actions,
}: {
  message: PublicMessage
  stageStatus?: WorkspaceStageStatus
  pendingSave?: boolean
  actions?: ReactNode
}) {
  const fromUser = message.role === "user"
  const progress = messageProgress(message.status, stageStatus, pendingSave)
  const status = message.parts.find((part) => part.type === "data-status")?.data
  const note = status?.status === message.status ? status.message : undefined
  const failed = message.status === "failed"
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
              {progress.label}
            </Badge>
          )}
        </MessageHeader>
        <MessageBody message={message} progress={progress} />
        {!fromUser && failed ? (
          <Alert variant="destructive">
            <TriangleAlertIcon />
            <AlertTitle>本次请求未完成</AlertTitle>
            <AlertDescription>
              {note || status?.reason || "没有保存新版本。"}
            </AlertDescription>
          </Alert>
        ) : note ? (
          <Marker>
            <MarkerContent>{note}</MarkerContent>
          </Marker>
        ) : null}
        {!fromUser && (actions || message.versionId) && (
          <MessageFooter className="flex-col items-start gap-2">
            {message.status === "saved" && message.versionId && (
              <Marker variant="separator">
                <MarkerIcon>
                  <GitCommitHorizontalIcon />
                </MarkerIcon>
                <MarkerContent title={message.versionId}>
                  版本 {message.versionId.slice(0, 8)}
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
