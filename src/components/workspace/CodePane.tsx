import { FileCodeIcon, ListTreeIcon } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
  CodeBlockHeader,
  CodeBlockLine,
  CodeBlockTitle,
} from "@/components/ui/code-block"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible"
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { Item, ItemFooter, ItemGroup } from "@/components/ui/item"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { useHighlightedCode } from "@/hooks/use-highlighted-code"
import type {
  AppFiles,
  CodePaneProps,
  ComponentMapping,
  Selection,
} from "@/types"

const kindLabels = {
  root: "根组件",
  page: "页面",
  component: "复用组件",
} satisfies Record<ComponentMapping["kind"], string>

type DeclarationLocation = { id: string; startLine: number; endLine: number }

function ComponentReference({
  component,
  onSelectComponent,
}: {
  component: ComponentMapping
  onSelectComponent: (component: ComponentMapping) => void
}) {
  const [open, setOpen] = useState(false)
  return (
    <AlertDialog open={open} onOpenChange={setOpen}>
      <AlertDialogTrigger render={<Button size="xs" variant="outline" />}>
        引用组件
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle className="wrap-anywhere">
            引用组件「{component.name}」？
          </AlertDialogTitle>
          <AlertDialogDescription className="wrap-anywhere">
            确认后，对话将引用 App.jsx 中的 {component.name}，替换当前引用。
            修改将影响所有使用位置。
            {component.kind === "component" &&
              "例如，共用同一组件的看板卡片会在所有列中一起更新。"}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>取消</AlertDialogCancel>
          <AlertDialogAction
            onClick={() => {
              setOpen(false)
              onSelectComponent(component)
            }}
          >
            确认引用
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

function ComponentDirectory({
  source,
  components,
  focusedId,
  onLocate,
  onSelectComponent,
}: {
  source: string
  components: ComponentMapping[]
  focusedId?: string
  onLocate: (location: DeclarationLocation) => void
  onSelectComponent: CodePaneProps["onSelectComponent"]
}) {
  const entries = useMemo(() => {
    // Top-level declarations arrive in source order. Count lines once, before CRLF normalization.
    let offset = 0
    let line = 1
    function lineAt(position: number) {
      while (offset < position) {
        if (source[offset] === "\n") line++
        offset++
      }
      return line
    }
    return components.map((component) => ({
      component,
      startLine: lineAt(component.start),
      endLine: lineAt(component.end - 1),
    }))
  }, [components, source])

  return (
    <Collapsible
      defaultOpen
      render={<aside aria-label="组件目录" />}
      className="group/directory flex max-h-2/5 min-h-0 shrink-0 flex-col gap-1 sm:max-h-full"
    >
      <CollapsibleTrigger
        render={<Button size="sm" variant="ghost" className="self-start" />}
      >
        <ListTreeIcon data-icon="inline-start" />
        <span className="sm:group-data-closed/directory:sr-only">组件目录</span>
      </CollapsibleTrigger>
      <CollapsibleContent className="min-h-0 overflow-y-auto p-1 sm:w-52">
        <ItemGroup>
          {entries.map(({ component, startLine, endLine }) => {
            const focused = component.id === focusedId
            return (
              <Item key={component.id} size="xs" className="p-0">
                <Button
                  variant={focused ? "secondary" : "ghost"}
                  size="sm"
                  className="h-auto w-full flex-col items-start py-2"
                  aria-current={focused}
                  onClick={() =>
                    onLocate({ id: component.id, startLine, endLine })
                  }
                >
                  <span className="max-w-full truncate" title={component.name}>
                    {component.name}
                  </span>
                  <span className="flex w-full items-center justify-between gap-2">
                    <Badge variant="outline">
                      {kindLabels[component.kind]}
                    </Badge>
                    <span className="text-xs text-muted-foreground tabular-nums">
                      {startLine}–{endLine} 行
                    </span>
                  </span>
                </Button>
                {component.kind === "root" ? (
                  <ItemFooter className="px-2">
                    <span className="text-xs text-muted-foreground">
                      仅定位 · 全局状态请直接对话
                    </span>
                  </ItemFooter>
                ) : focused && onSelectComponent ? (
                  <ItemFooter className="px-2">
                    <ComponentReference
                      component={component}
                      onSelectComponent={onSelectComponent}
                    />
                  </ItemFooter>
                ) : null}
              </Item>
            )
          })}
        </ItemGroup>
      </CollapsibleContent>
    </Collapsible>
  )
}

function SourceFile({
  name,
  source,
  selection,
  focus,
}: {
  name: keyof AppFiles
  source: string
  selection?: Selection
  focus?: DeclarationLocation
}) {
  const lines = useHighlightedCode(
    source.replace(/\r\n/g, "\n"),
    name === "App.jsx" ? "jsx" : "css"
  )
  const firstHighlight = useRef<HTMLSpanElement>(null)
  let startLine = focus?.startLine ?? 0
  let endLine = focus?.endLine ?? 0
  if (
    !focus &&
    selection &&
    source.slice(selection.start, selection.end) === selection.originalSource
  ) {
    startLine = source.slice(0, selection.start).split("\n").length
    endLine = source.slice(0, selection.end - 1).split("\n").length
  }

  useEffect(() => {
    if (focus || startLine)
      firstHighlight.current?.scrollIntoView({ block: "center" })
  }, [focus, startLine])

  return (
    <CodeBlock className="h-full min-h-0 flex-1">
      <CodeBlockHeader>
        <CodeBlockTitle>{name}</CodeBlockTitle>
        <CodeBlockActions>
          <CodeBlockCopyButton value={source} aria-label={`复制 ${name}`} />
        </CodeBlockActions>
      </CodeBlockHeader>
      <CodeBlockContent lineNumbers>
        {lines.map((line, index) => {
          const lineNumber = index + 1
          return (
            <CodeBlockLine
              key={lineNumber}
              ref={lineNumber === startLine ? firstHighlight : undefined}
              variant={
                lineNumber >= startLine && lineNumber <= endLine
                  ? "highlighted"
                  : "default"
              }
            >
              {line}
            </CodeBlockLine>
          )
        })}
      </CodeBlockContent>
    </CodeBlock>
  )
}

export function CodePane({
  files,
  selectedTarget,
  componentsEnabled,
  componentIndex,
  onSelectComponent,
}: CodePaneProps) {
  const [focus, setFocus] = useState<DeclarationLocation>()
  const selection = selectedTarget?.selection
  if (!files) {
    return (
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <FileCodeIcon />
          </EmptyMedia>
          <EmptyTitle>暂无源码</EmptyTitle>
          <EmptyDescription>
            首个版本保存后，可以在这里查看和复制源码。
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    )
  }

  return (
    <Tabs defaultValue="App.jsx" className="h-full min-h-0 min-w-0 flex-1 p-3">
      <TabsList aria-label="项目源码">
        <TabsTrigger value="App.jsx">App.jsx</TabsTrigger>
        <TabsTrigger value="styles.css">styles.css</TabsTrigger>
      </TabsList>
      <TabsContent value="App.jsx" className="min-h-0">
        <div className="flex h-full flex-col gap-3 sm:flex-row">
          {componentsEnabled && componentIndex?.length ? (
            <ComponentDirectory
              source={files["App.jsx"]}
              components={componentIndex}
              focusedId={
                focus?.id ??
                (selection?.kind === "component"
                  ? selection.componentId
                  : undefined)
              }
              onLocate={setFocus}
              onSelectComponent={onSelectComponent}
            />
          ) : null}
          <SourceFile
            name="App.jsx"
            source={files["App.jsx"]}
            selection={selection}
            focus={focus}
          />
        </div>
      </TabsContent>
      <TabsContent value="styles.css" className="min-h-0">
        <SourceFile name="styles.css" source={files["styles.css"]} />
      </TabsContent>
    </Tabs>
  )
}
