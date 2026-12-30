import { FileCodeIcon } from "lucide-react"
import { useEffect, useRef } from "react"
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
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { useHighlightedCode } from "@/hooks/use-highlighted-code"
import type { AppFiles, CodePaneProps, Selection } from "@/types"

function SourceFile({
  name,
  source,
  selection,
}: {
  name: keyof AppFiles
  source: string
  selection?: Selection
}) {
  const lines = useHighlightedCode(
    source.replace(/\r\n/g, "\n"),
    name === "App.jsx" ? "jsx" : "css"
  )
  const firstHighlight = useRef<HTMLSpanElement>(null)
  let startLine = 0
  let endLine = 0
  if (
    selection &&
    source.slice(selection.start, selection.end) === selection.originalSource
  ) {
    startLine = source.slice(0, selection.start).split("\n").length
    endLine = source.slice(0, selection.end - 1).split("\n").length
  }

  useEffect(() => {
    if (startLine) firstHighlight.current?.scrollIntoView({ block: "center" })
  }, [startLine])

  return (
    <CodeBlock className="h-full">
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
        <div className="flex h-full gap-3">
          {componentsEnabled && componentIndex?.length && onSelectComponent ? (
            <aside
              aria-label="组件目录"
              className="flex max-w-1/3 flex-col gap-1 overflow-auto"
            >
              {componentIndex.map((component) => (
                <Button
                  key={component.id}
                  variant="ghost"
                  size="sm"
                  onClick={() => onSelectComponent(component)}
                >
                  {component.name}
                </Button>
              ))}
            </aside>
          ) : null}
          <SourceFile
            name="App.jsx"
            source={files["App.jsx"]}
            selection={selectedTarget?.selection}
          />
        </div>
      </TabsContent>
      <TabsContent value="styles.css" className="min-h-0">
        <SourceFile name="styles.css" source={files["styles.css"]} />
      </TabsContent>
    </Tabs>
  )
}
