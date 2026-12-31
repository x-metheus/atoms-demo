import {
  createFileRoute,
  type HistoryState,
  Link,
  redirect,
  useRouter,
} from "@tanstack/react-router"
import { createServerFn } from "@tanstack/react-start"
import {
  getRequestHeaders,
  setResponseHeader,
} from "@tanstack/react-start/server"
import {
  AppWindowIcon,
  ArrowRightIcon,
  ArrowUpIcon,
  ArrowUpLeftIcon,
  AtomIcon,
  BookOpenIcon,
  CameraIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  DatabaseZapIcon,
  EllipsisIcon,
  ExternalLinkIcon,
  FolderOpenIcon,
  InfoIcon,
  KanbanIcon,
  Trash2Icon,
} from "lucide-react"
import { type CSSProperties, Fragment, useRef, useState } from "react"
import { z } from "zod/mini"
import { AccountMenu } from "@/components/auth/AccountMenu"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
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
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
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
  ItemGroup,
  ItemMedia,
  ItemSeparator,
  ItemTitle,
} from "@/components/ui/item"
import { Spinner } from "@/components/ui/spinner"
import { getSessionFromHeaders } from "@/db/auth.server"
import { listProjects } from "@/db/versions.server"
import { isModelConfigured } from "@/lib/env.server"
import type { ProjectSummary } from "@/types"

const getHomeData = createServerFn({ method: "GET" }).handler(async () => {
  setResponseHeader("Cache-Control", "no-store")

  const session = await getSessionFromHeaders(getRequestHeaders())
  if (!session) throw redirect({ to: "/login" })
  const result = await listProjects({
    userId: session.user.id,
    limit: 20,
  }).catch(() => null)

  return {
    projects: result?.projects ?? [],
    modelConfigured: isModelConfigured(),
    dbAvailable: result !== null,
  }
})

export const Route = createFileRoute("/_authed/")({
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
  const { user } = Route.useRouteContext()
  const { projects, modelConfigured, dbAvailable } = Route.useLoaderData()
  const navigate = Route.useNavigate()
  const promptRef = useRef<HTMLTextAreaElement>(null)
  const [prompt, setPrompt] = useState("")
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const canGenerate =
    dbAvailable && modelConfigured && !creating && !!prompt.trim()

  async function startProject() {
    if (!canGenerate) return
    setCreating(true)
    setError(null)
    const message = prompt.trim()
    const body = {
      title: Array.from(message.replace(/\s+/g, " ")).slice(0, 24).join(""),
    }
    try {
      const response = await fetch("/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      })
      if (response.status === 401) {
        window.location.assign("/login?redirect=/")
        return
      }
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
        state: storePendingPrompt(project.id, message),
      })
    } catch {
      setError("无法打开项目，请检查网络并刷新页面，在最近项目中查看创建结果。")
    } finally {
      setCreating(false)
    }
  }

  return (
    <div className="mx-auto flex min-h-svh max-w-5xl flex-col gap-10 px-4 py-6 sm:gap-14 sm:px-8">
      <header className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-2 font-semibold tracking-tight sm:text-lg">
          <AtomIcon aria-hidden="true" />
          Atoms Demo
        </span>
        <AccountMenu user={user} />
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
              void startProject()
            }}
          >
            <FieldGroup>
              <Field data-disabled={creating}>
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
                    disabled={creating}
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
                      {creating ? (
                        <Spinner data-icon="inline-start" />
                      ) : (
                        <ArrowUpIcon data-icon="inline-start" />
                      )}
                      {creating ? "正在创建" : "生成应用"}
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
                暂时无法创建项目或读取最近项目，请稍后刷新页面。
                {!modelConfigured && "模型尚未配置，实时生成已关闭。"}
              </AlertDescription>
            </Alert>
          ) : !modelConfigured ? (
            <Alert>
              <InfoIcon />
              <AlertTitle>实时生成已关闭</AlertTitle>
              <AlertDescription>
                当前未配置模型。你仍可在最近项目中打开已保存应用进行预览。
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
                    disabled={creating}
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
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "Asia/Shanghai",
})

function ProjectActions({
  project,
  updated,
}: {
  project: ProjectSummary
  updated: string
}) {
  const router = useRouter()
  const triggerRef = useRef<HTMLButtonElement>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function handleDelete() {
    if (deleting) return
    setDeleting(true)
    setError(null)
    try {
      const response = await fetch(`/api/projects/${project.id}`, {
        method: "DELETE",
      })
      if (response.status === 401) {
        window.location.assign("/login?redirect=/")
        return
      }
      if (!response.ok && response.status !== 404) {
        setError(
          response.status === 429
            ? "项目正在生成或修复中，请稍后重试。"
            : "删除项目失败，请稍后重试。"
        )
        return
      }
      await router.invalidate({ sync: true })
      setConfirmDelete(false)
    } catch {
      setError("网络连接异常，请刷新页面确认删除结果。")
    } finally {
      setDeleting(false)
    }
  }

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              ref={triggerRef}
              variant="ghost"
              size="icon-lg"
              className="cursor-pointer"
            />
          }
          aria-label={`更多操作，${project.title}，更新于 ${updated}`}
        >
          <EllipsisIcon
            aria-hidden="true"
            className="text-muted-foreground group-hover/button:text-foreground group-aria-expanded/button:text-foreground"
          />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          className="w-40 p-1.5"
          finalFocus={confirmDelete ? false : undefined}
        >
          <DropdownMenuGroup>
            {project.currentVersionId ? (
              <DropdownMenuItem
                className="min-h-9 cursor-pointer"
                render={
                  <Link
                    to="/preview/$id"
                    params={{ id: project.id }}
                    target="_blank"
                    rel="noopener noreferrer"
                    preload={false}
                  />
                }
              >
                <ExternalLinkIcon aria-hidden="true" />
                预览应用<span className="sr-only">（在新标签页打开）</span>
              </DropdownMenuItem>
            ) : (
              <DropdownMenuItem disabled className="min-h-9">
                <ExternalLinkIcon aria-hidden="true" />
                生成后可预览
              </DropdownMenuItem>
            )}
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <DropdownMenuGroup>
            <DropdownMenuItem
              className="min-h-9 cursor-pointer"
              variant="destructive"
              onClick={() => setConfirmDelete(true)}
            >
              <Trash2Icon aria-hidden="true" />
              删除项目
            </DropdownMenuItem>
          </DropdownMenuGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      <AlertDialog
        open={confirmDelete}
        onOpenChange={(next) => {
          if (deleting) return
          setConfirmDelete(next)
          setError(null)
        }}
      >
        <AlertDialogContent finalFocus={triggerRef}>
          <AlertDialogHeader>
            <AlertDialogTitle className="wrap-anywhere">
              删除项目「{project.title}」？
            </AlertDialogTitle>
            <AlertDialogDescription>
              {`该项目更新于 ${updated}。删除后将无法再访问此项目、对话和历史版本。应用内无法撤销。`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {error && (
            <Alert variant="destructive">
              <CircleAlertIcon />
              <AlertTitle>{error}</AlertTitle>
            </Alert>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>取消</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={deleting}
              onClick={handleDelete}
            >
              {deleting && <Spinner data-icon="inline-start" />}
              {deleting ? "正在删除" : "确认删除"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

function RecentProjectRow({ project }: { project: ProjectSummary }) {
  const updated = projectDate.format(new Date(project.updatedAt))
  // Keep the same icon color when projects with identical titles change order.
  const hue = Number.parseInt(project.id.slice(0, 4), 16) % 360
  const StatusIcon = project.currentVersionId
    ? CircleCheckIcon
    : CircleDashedIcon

  return (
    <Item className="flex-nowrap gap-0 rounded-none border-0 p-0 pr-2 hover:bg-muted/60 has-focus-visible:bg-muted/60 has-[a:focus-visible]:inset-ring-2 has-[a:focus-visible]:inset-ring-ring sm:pr-3">
      <Link
        to="/project/$id"
        params={{ id: project.id }}
        className="group/open flex min-w-0 flex-1 items-center gap-3 py-3 pr-2 pl-3 outline-none sm:gap-3.5 sm:px-4"
      >
        <ItemMedia
          aria-hidden="true"
          className="size-9 rounded-xl bg-project-icon/10 text-project-icon max-[360px]:hidden"
          style={{ "--project-hue": hue } as CSSProperties}
        >
          <AppWindowIcon size={20} strokeWidth={1.75} />
        </ItemMedia>
        <ItemContent className="min-w-0 gap-1.5 md:flex-row md:items-center md:gap-6">
          <ItemTitle className="max-w-full min-w-0 md:flex-1">
            <span className="truncate" title={project.title}>
              {project.title}
            </span>
            <ArrowRightIcon
              aria-hidden="true"
              size={16}
              className="shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover/open:opacity-100 group-focus-visible/open:opacity-100 motion-reduce:transition-none pointer-coarse:hidden"
            />
          </ItemTitle>
          <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground md:gap-6">
            <Badge variant="outline">
              <StatusIcon data-icon="inline-start" aria-hidden="true" />
              {project.currentVersionId ? "已生成" : "待生成"}
            </Badge>
            <time
              className="whitespace-nowrap tabular-nums"
              dateTime={project.updatedAt}
              title={`更新于 ${updated}（北京时间）`}
            >
              <span className="max-[430px]:sr-only">更新于 </span>
              {updated}
            </time>
          </div>
        </ItemContent>
      </Link>
      <ItemActions>
        <ProjectActions project={project} updated={updated} />
      </ItemActions>
    </Item>
  )
}

function RecentProjects({ projects }: { projects: ProjectSummary[] }) {
  return (
    <section className="flex flex-col gap-4">
      <h2 className="flex items-center gap-2 text-lg font-semibold">
        最近项目
        {projects.length > 0 && (
          <Badge
            variant="secondary"
            aria-label={`当前显示 ${projects.length} 个项目`}
          >
            {projects.length}
          </Badge>
        )}
      </h2>
      {projects.length === 0 ? (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <FolderOpenIcon />
            </EmptyMedia>
            <EmptyTitle>还没有项目</EmptyTitle>
            <EmptyDescription>
              输入需求生成应用后，你的项目会显示在这里。
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <ItemGroup className="gap-0 overflow-hidden rounded-2xl border bg-card shadow-xs">
          {projects.map((project, index) => (
            <Fragment key={project.id}>
              {index > 0 && <ItemSeparator className="my-0" />}
              <RecentProjectRow project={project} />
            </Fragment>
          ))}
        </ItemGroup>
      )}
    </section>
  )
}
