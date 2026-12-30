import {
  createFileRoute,
  type HistoryState,
  Link,
} from "@tanstack/react-router"
import { createServerFn } from "@tanstack/react-start"
import {
  appendResponseHeader,
  getRequest,
  setResponseHeader,
} from "@tanstack/react-start/server"
import {
  ArrowUpIcon,
  ArrowUpLeftIcon,
  AtomIcon,
  BookOpenIcon,
  CameraIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  DatabaseZapIcon,
  FolderOpenIcon,
  InfoIcon,
  KanbanIcon,
  PlayIcon,
} from "lucide-react"
import { useRef, useState } from "react"
import { z } from "zod/mini"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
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
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item"
import { Separator } from "@/components/ui/separator"
import { Spinner } from "@/components/ui/spinner"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import { resolveVisitor } from "@/db/auth.server"
import { listProjects } from "@/db/versions.server"
import { isModelConfigured } from "@/lib/env.server"
import type { ProjectSummary } from "@/types"

const getHomeData = createServerFn({ method: "GET" }).handler(async () => {
  const visitor = resolveVisitor(getRequest())
  if (visitor.setCookieHeader) {
    appendResponseHeader("Set-Cookie", visitor.setCookieHeader)
  }
  setResponseHeader("Cache-Control", "no-store")

  const result = await listProjects({
    visitorId: visitor.visitorId,
    limit: 20,
  }).catch(() => null)

  return {
    visitorScope: visitor.visitorScope,
    projects: result?.projects ?? [],
    modelConfigured: isModelConfigured(),
    dbAvailable: result !== null,
  }
})

export const Route = createFileRoute("/")({
  loader: () => getHomeData(),
  gcTime: 0,
  component: HomePage,
})

const MAX_PROMPT_LENGTH = 4000
const examples = [
  {
    title: "项目看板",
    icon: KanbanIcon,
    prompt:
      "创建三栏任务看板，支持新增、删除任务和切换状态。点击任务进入详情，能添加备注并返回看板。",
  },
  {
    title: "摄影报价器",
    icon: CameraIcon,
    prompt:
      "做一个摄影报价器，可以选择拍摄套餐、调整拍摄时长、加选精修和相册，实时显示总价和各项费用明细。",
  },
  {
    title: "读书进度",
    icon: BookOpenIcon,
    prompt:
      "做一个个人书架，列表显示每本书的阅读进度。可以更新已读页数，点开书籍查看详情、撰写和阅读书评。",
  },
]

const createdProjectSchema = z.object({ project: z.object({ id: z.uuid() }) })
type ProjectSource = "prompt" | "board"

declare module "@tanstack/react-router" {
  interface HistoryState {
    pendingPrompt?: { prompt: string; requestId: string; createdAt: number }
  }
}

function storePendingPrompt(
  projectId: string,
  prompt: string
): HistoryState | undefined {
  const pendingPrompt = {
    prompt,
    requestId: crypto.randomUUID(),
    createdAt: Date.now(),
  }
  try {
    sessionStorage.setItem(
      `atoms:pending-prompt:${projectId}`,
      JSON.stringify(pendingPrompt)
    )
  } catch {
    // Navigation state keeps the same request ID without exposing the prompt in the URL.
    return { pendingPrompt }
  }
}

function HomePage() {
  const { projects, modelConfigured, dbAvailable } = Route.useLoaderData()
  const navigate = Route.useNavigate()
  const promptRef = useRef<HTMLTextAreaElement>(null)
  const [prompt, setPrompt] = useState("")
  const [creating, setCreating] = useState<ProjectSource | null>(null)
  const [error, setError] = useState<string | null>(null)
  const busy = creating !== null
  const canGenerate = dbAvailable && modelConfigured && !busy && !!prompt.trim()

  async function startProject(source: ProjectSource) {
    if (busy || !dbAvailable || (source === "prompt" && !canGenerate)) return
    setCreating(source)
    setError(null)
    const message = prompt.trim()
    const body =
      source === "board"
        ? { seedId: "board" }
        : {
            title: Array.from(message.replace(/\s+/g, " "))
              .slice(0, 24)
              .join(""),
          }
    try {
      const response = await fetch("/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      })
      if (!response.ok) {
        setError(
          response.status === 503
            ? "数据库暂时不可用，请稍后重试。"
            : "创建项目失败，请刷新页面后重试。"
        )
        return
      }
      const { project } = createdProjectSchema.parse(await response.json())
      await navigate({
        to: "/project/$id",
        params: { id: project.id },
        state:
          source === "prompt"
            ? storePendingPrompt(project.id, message)
            : undefined,
      })
    } catch {
      setError("无法打开项目，请检查网络并刷新页面，在最近项目中查看创建结果。")
    } finally {
      setCreating(null)
    }
  }

  return (
    <div className="mx-auto flex min-h-svh max-w-5xl flex-col gap-10 px-4 py-6 sm:gap-14 sm:px-8">
      <header className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-2 font-semibold tracking-tight sm:text-lg">
          <AtomIcon aria-hidden="true" />
          Atoms Demo
        </span>
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                size="lg"
                variant={modelConfigured ? "outline" : "default"}
                disabled={!dbAvailable || busy}
                onClick={() => void startProject("board")}
              />
            }
          >
            {creating === "board" ? (
              <Spinner data-icon="inline-start" />
            ) : (
              <PlayIcon data-icon="inline-start" />
            )}
            {creating === "board" ? "正在复制看板" : "打开已生成示例"}
          </TooltipTrigger>
          <TooltipContent>复制一份项目看板，无需调用模型。</TooltipContent>
        </Tooltip>
      </header>

      <main className="flex flex-col gap-10 pb-10">
        <section className="mx-auto flex w-full max-w-3xl flex-col gap-5">
          <div className="flex flex-col gap-3 text-center">
            <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">
              你想做个什么应用？
            </h1>
            <p className="text-sm text-balance text-muted-foreground sm:text-base">
              描述你的想法，生成可交互的 React
              应用。你可以在预览中点选元素，继续修改。
            </p>
          </div>
          <form
            onSubmit={(event) => {
              event.preventDefault()
              void startProject("prompt")
            }}
          >
            <FieldGroup>
              <Field data-disabled={busy}>
                <FieldLabel className="sr-only" htmlFor="project-prompt">
                  应用需求
                </FieldLabel>
                <InputGroup className="p-2">
                  <InputGroupTextarea
                    id="project-prompt"
                    ref={promptRef}
                    className="max-h-64 min-h-24"
                    placeholder="例如，做一个旅行清单，按目的地整理物品，出发前逐项勾选…"
                    value={prompt}
                    maxLength={MAX_PROMPT_LENGTH}
                    disabled={busy}
                    onChange={(event) => setPrompt(event.target.value)}
                    onKeyDown={(event) => {
                      if (
                        event.key !== "Enter" ||
                        event.shiftKey ||
                        event.nativeEvent.isComposing ||
                        // Safari can end composition before dispatching the IME's Enter.
                        event.nativeEvent.keyCode === 229
                      ) {
                        return
                      }
                      event.preventDefault()
                      if (!event.repeat && canGenerate) {
                        event.currentTarget.form?.requestSubmit()
                      }
                    }}
                  />
                  <InputGroupAddon align="block-end">
                    <InputGroupText className="hidden sm:flex">
                      Enter 发送 · Shift + Enter 换行
                    </InputGroupText>
                    <InputGroupText className="ml-auto">
                      {prompt.length} / {MAX_PROMPT_LENGTH}
                    </InputGroupText>
                    <InputGroupButton
                      type="submit"
                      variant="default"
                      size="sm"
                      disabled={!canGenerate}
                    >
                      {creating === "prompt" ? (
                        <Spinner data-icon="inline-start" />
                      ) : (
                        <ArrowUpIcon data-icon="inline-start" />
                      )}
                      {creating === "prompt" ? "正在创建" : "生成应用"}
                    </InputGroupButton>
                  </InputGroupAddon>
                </InputGroup>
              </Field>
            </FieldGroup>
          </form>
          {!dbAvailable ? (
            <Alert variant="destructive">
              <DatabaseZapIcon />
              <AlertTitle>数据库暂时不可用</AlertTitle>
              <AlertDescription>
                暂时无法创建项目、打开示例或读取最近项目，请稍后刷新页面。
                {!modelConfigured && "模型尚未配置，实时生成已关闭。"}
              </AlertDescription>
            </Alert>
          ) : !modelConfigured ? (
            <Alert>
              <InfoIcon />
              <AlertTitle>实时生成已关闭</AlertTitle>
              <AlertDescription>
                当前未配置模型。你仍可打开已生成示例，或继续使用最近项目中的已保存应用。
              </AlertDescription>
            </Alert>
          ) : null}
          {error && (
            <Alert variant="destructive">
              <CircleAlertIcon />
              <AlertTitle>{error}</AlertTitle>
            </Alert>
          )}
        </section>

        <section className="flex flex-col gap-4">
          <h2 className="text-lg font-semibold">从示例开始</h2>
          <div className="grid gap-4 md:grid-cols-3">
            {examples.map(({ title, icon: Icon, prompt: example }) => (
              <Card key={title} className="relative">
                <CardHeader>
                  <CardTitle className="flex items-center gap-2">
                    <Icon aria-hidden="true" />
                    {title}
                  </CardTitle>
                  <CardDescription>{example}</CardDescription>
                </CardHeader>
                <CardFooter className="mt-auto">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="cursor-pointer after:absolute after:inset-0 active:not-aria-[haspopup]:translate-none"
                    aria-label={`填入${title}示例并编辑`}
                    disabled={busy}
                    onClick={() => {
                      setPrompt(example)
                      promptRef.current?.focus()
                    }}
                  >
                    <ArrowUpLeftIcon data-icon="inline-start" />
                    填入并编辑
                  </Button>
                </CardFooter>
              </Card>
            ))}
          </div>
        </section>
        {dbAvailable && <RecentProjects projects={projects} />}
      </main>
    </div>
  )
}

const projectDate = new Intl.DateTimeFormat("zh-CN", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "Asia/Shanghai",
})

function RecentProjects({ projects }: { projects: ProjectSummary[] }) {
  return (
    <section className="flex flex-col gap-4">
      <h2 className="text-lg font-semibold">最近项目</h2>
      <Separator />
      {projects.length === 0 ? (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <FolderOpenIcon />
            </EmptyMedia>
            <EmptyTitle>还没有项目</EmptyTitle>
            <EmptyDescription>
              打开已生成示例后，你的看板副本会显示在这里。
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <ItemGroup>
          {projects.map(({ id, title, updatedAt, currentVersionId }) => (
            <Item
              key={id}
              size="sm"
              variant="outline"
              render={<Link to="/project/$id" params={{ id }} />}
            >
              <ItemContent className="min-w-0">
                <ItemTitle className="max-w-full">
                  <span className="truncate">{title}</span>
                </ItemTitle>
                <ItemDescription>
                  更新于{" "}
                  <time dateTime={updatedAt} title="北京时间">
                    {projectDate.format(new Date(updatedAt))}
                  </time>
                </ItemDescription>
              </ItemContent>
              <ItemActions>
                <Badge variant={currentVersionId ? "secondary" : "outline"}>
                  {currentVersionId ? "已生成" : "待生成"}
                </Badge>
                <ItemMedia variant="icon">
                  <ChevronRightIcon />
                </ItemMedia>
              </ItemActions>
            </Item>
          ))}
        </ItemGroup>
      )}
    </section>
  )
}
