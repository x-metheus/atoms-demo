import {
  ArrowUpIcon,
  InfoIcon,
  MessageSquareTextIcon,
  RotateCcwIcon,
  SaveIcon,
  SquareIcon,
  TriangleAlertIcon,
} from "lucide-react"
import { useId, useState } from "react"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field"
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupText,
  InputGroupTextarea,
} from "@/components/ui/input-group"
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from "@/components/ui/message-scroller"
import { Switch } from "@/components/ui/switch"
import type { ChatPanelProps } from "@/types"
import { MessageCard } from "./MessageCard"
import { SelectionChip } from "./SelectionChip"

const MAX_LENGTH = 4000

export function ChatPanel({
  messages,
  stageStatus,
  isBusy,
  activeRequestId,
  modelConfigured,
  readOnly,
  onReadOnlyChange,
  selectedTarget,
  onClearSelection,
  pendingSave,
  canRetryGenerate,
  errorBanner,
  onSend,
  onCancel,
  onRetrySave,
  onRetryGenerate,
}: ChatPanelProps) {
  const [prompt, setPrompt] = useState("")
  const promptId = useId()
  const readOnlyId = useId()
  const disabled = !modelConfigured || isBusy || pendingSave !== null
  const canSend =
    !disabled && prompt.trim().length > 0 && prompt.length <= MAX_LENGTH
  const retryTarget = pendingSave
    ? messages.find(
        (message) =>
          message.role === "assistant" &&
          message.requestId === pendingSave.ref.requestId
      )
    : messages.at(-1)
  const retry =
    pendingSave !== null ? (
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={isBusy}
        onClick={onRetrySave}
      >
        <SaveIcon data-icon="inline-start" />
        重试保存
      </Button>
    ) : canRetryGenerate ? (
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={!modelConfigured || isBusy}
        onClick={onRetryGenerate}
      >
        <RotateCcwIcon data-icon="inline-start" />
        重新生成
      </Button>
    ) : null
  const error = errorBanner || pendingSave?.errorMessage
  return (
    <section
      aria-label="项目对话"
      className="flex h-full min-h-0 min-w-0 flex-col bg-background"
    >
      <MessageScrollerProvider autoScroll defaultScrollPosition="last-anchor">
        <MessageScroller className="flex-1">
          <MessageScrollerViewport aria-label="对话记录">
            <MessageScrollerContent className="gap-6 px-4 py-5">
              {messages.length === 0 && (
                <MessageScrollerItem messageId="empty" className="my-auto">
                  <Empty className="px-4">
                    <EmptyHeader>
                      <EmptyMedia variant="icon">
                        <MessageSquareTextIcon />
                      </EmptyMedia>
                      <EmptyTitle>还没有对话</EmptyTitle>
                      {modelConfigured && (
                        <EmptyDescription>
                          描述你想做的应用，或开启「仅咨询」提问。
                        </EmptyDescription>
                      )}
                    </EmptyHeader>
                  </Empty>
                </MessageScrollerItem>
              )}
              {messages.map((message) => (
                <MessageScrollerItem
                  key={message.id}
                  messageId={message.id}
                  scrollAnchor={message.role === "user"}
                >
                  <MessageCard
                    message={message}
                    stageStatus={
                      message.requestId === activeRequestId
                        ? stageStatus
                        : "idle"
                    }
                    pendingSave={
                      message.requestId === pendingSave?.ref.requestId
                    }
                    actions={message === retryTarget ? retry : null}
                  />
                </MessageScrollerItem>
              ))}
            </MessageScrollerContent>
          </MessageScrollerViewport>
          <MessageScrollerButton aria-label="跳到最新消息" />
        </MessageScroller>
      </MessageScrollerProvider>
      <form
        className="flex shrink-0 flex-col gap-3 p-4 pt-2"
        onSubmit={(event) => {
          event.preventDefault()
          if (!canSend) return
          onSend(prompt.trim())
          setPrompt("")
        }}
      >
        {!modelConfigured && (
          <Alert>
            <InfoIcon />
            <AlertTitle>实时生成已关闭</AlertTitle>
            <AlertDescription>
              当前未配置模型。你仍可查看历史对话，使用已保存的作品和示例。
            </AlertDescription>
          </Alert>
        )}
        {error && (
          <Alert variant="destructive">
            <TriangleAlertIcon />
            <AlertTitle>
              {pendingSave ? "尚未确认保存" : "请求遇到问题"}
            </AlertTitle>
            <AlertDescription className="wrap-anywhere">
              {error}
            </AlertDescription>
          </Alert>
        )}
        {retryTarget?.role !== "assistant" && retry}
        <FieldGroup>
          <Field data-disabled={disabled}>
            <FieldLabel htmlFor={promptId} className="sr-only">
              消息
            </FieldLabel>
            <InputGroup>
              {selectedTarget && (
                <InputGroupAddon align="block-start">
                  <SelectionChip
                    target={selectedTarget}
                    onClear={onClearSelection}
                  />
                </InputGroupAddon>
              )}
              <InputGroupTextarea
                id={promptId}
                aria-describedby={`${promptId}-count`}
                placeholder={
                  readOnly
                    ? "询问当前应用，不修改代码"
                    : "描述需求或想做的修改…"
                }
                className="max-h-40"
                maxLength={MAX_LENGTH}
                value={prompt}
                disabled={disabled}
                onChange={(event) => setPrompt(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (
                    event.nativeEvent.isComposing ||
                    event.nativeEvent.keyCode === 229
                  ) {
                    return
                  }
                  if (event.key === "Escape" && selectedTarget) {
                    onClearSelection()
                  }
                  if (event.key !== "Enter" || event.shiftKey) return
                  event.preventDefault()
                  if (canSend) event.currentTarget.form?.requestSubmit()
                }}
              />
              <InputGroupAddon align="block-end" className="flex-wrap">
                <Field
                  orientation="horizontal"
                  className="w-fit gap-2"
                  data-disabled={disabled}
                >
                  <Switch
                    id={readOnlyId}
                    size="sm"
                    checked={readOnly}
                    disabled={disabled}
                    onCheckedChange={onReadOnlyChange}
                  />
                  <FieldLabel htmlFor={readOnlyId}>仅咨询</FieldLabel>
                </Field>
                <InputGroupText
                  id={`${promptId}-count`}
                  className="ml-auto tabular-nums"
                >
                  {prompt.length}/{MAX_LENGTH}
                </InputGroupText>
                {isBusy ? (
                  <InputGroupButton
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={onCancel}
                  >
                    <SquareIcon data-icon="inline-start" />
                    取消
                  </InputGroupButton>
                ) : (
                  <InputGroupButton
                    type="submit"
                    size="sm"
                    variant="default"
                    disabled={!canSend}
                  >
                    <ArrowUpIcon data-icon="inline-start" />
                    发送
                  </InputGroupButton>
                )}
              </InputGroupAddon>
            </InputGroup>
          </Field>
        </FieldGroup>
      </form>
    </section>
  )
}
