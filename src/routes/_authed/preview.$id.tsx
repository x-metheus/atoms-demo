import {
  createFileRoute,
  Link,
  notFound,
  redirect,
} from "@tanstack/react-router"
import { createServerFn } from "@tanstack/react-start"
import {
  getRequestHeaders,
  setResponseHeader,
} from "@tanstack/react-start/server"
import {
  AlertCircleIcon,
  AppWindowIcon,
  ArrowLeftIcon,
  FolderSearchIcon,
  RefreshCwIcon,
  XIcon,
} from "lucide-react"
import { useEffect, useRef, useState } from "react"
import {
  Alert,
  AlertAction,
  AlertDescription,
  AlertTitle,
} from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import {
  Empty,
  EmptyContent,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { Spinner } from "@/components/ui/spinner"
import { getSessionFromHeaders } from "@/db/auth.server"
import { getProjectPreview, VersionsServiceError } from "@/db/versions.server"
import { isValidUuid, sanitizeRedirectPath } from "@/lib/utils"
import { compileStandaloneApp } from "@/preview/compile.server"
import { mountStandalonePreview } from "@/preview/standalone"

const getPreviewData = createServerFn({ method: "GET" })
  .validator((data: { projectId: string; versionId?: string }) => {
    if (
      typeof data?.projectId !== "string" ||
      !isValidUuid(data.projectId) ||
      (data.versionId !== undefined &&
        (typeof data.versionId !== "string" || !isValidUuid(data.versionId)))
    ) {
      throw notFound()
    }
    return data
  })
  .handler(async ({ data: { projectId, versionId } }) => {
    setResponseHeader("Cache-Control", "no-store")
    const session = await getSessionFromHeaders(getRequestHeaders())
    if (!session) {
      throw redirect({
        to: "/login",
        search: {
          redirect: sanitizeRedirectPath(
            versionId
              ? `/preview/${projectId}?versionId=${versionId}`
              : `/preview/${projectId}`
          ),
        },
      })
    }
    const result = await getProjectPreview({
      userId: session.user.id,
      projectId,
      versionId,
    }).catch((error) => {
      if (error instanceof VersionsServiceError && error.statusCode === 404) {
        throw notFound()
      }
      throw error
    })
    if (!result) throw notFound()

    const project = {
      projectId: result.project.id,
      title: result.project.title,
    }
    if (!result.version) return { ...project, version: null }
    const { id, files } = result.version
    const compiled = compileStandaloneApp(files, id)
    return {
      ...project,
      version: compiled.ok
        ? { id, js: compiled.js, css: compiled.css, compileError: null }
        : { id, js: null, css: null, compileError: compiled.message },
    }
  })

export const Route = createFileRoute("/_authed/preview/$id")({
  validateSearch: (search): { versionId?: string } => ({
    versionId:
      typeof search.versionId === "string"
        ? search.versionId.trim() || undefined
        : undefined,
  }),
  loaderDeps: ({ search }) => ({ versionId: search.versionId }),
  loader: ({ params, deps }) =>
    getPreviewData({
      data: { projectId: params.id, versionId: deps.versionId },
    }),
  gcTime: 0,
  head: ({ loaderData }) => ({
    meta: [{ title: loaderData?.title ?? "应用预览" }],
  }),
  pendingComponent: () => (
    <main className="grid h-dvh w-screen place-items-center bg-background">
      <Spinner aria-label="正在加载应用" />
    </main>
  ),
  notFoundComponent: () => <PreviewEmpty />,
  component: PreviewPage,
})

function WorkspaceLink({ projectId }: { projectId: string }) {
  return (
    <Button
      render={<Link to="/project/$id" params={{ id: projectId }} />}
      nativeButton={false}
      variant="outline"
    >
      <ArrowLeftIcon data-icon="inline-start" />
      返回工作台
    </Button>
  )
}

function PreviewEmpty({ projectId }: { projectId?: string }) {
  return (
    <main className="flex min-h-dvh items-center p-4">
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon">
            {projectId ? <AppWindowIcon /> : <FolderSearchIcon />}
          </EmptyMedia>
          <EmptyTitle>
            <h1>
              {projectId ? "应用还没有可预览的版本" : "找不到应用或指定版本"}
            </h1>
          </EmptyTitle>
        </EmptyHeader>
        <EmptyContent>
          {projectId ? (
            <WorkspaceLink projectId={projectId} />
          ) : (
            <Button render={<Link to="/" />} nativeButton={false}>
              <ArrowLeftIcon data-icon="inline-start" />
              返回首页
            </Button>
          )}
        </EmptyContent>
      </Empty>
    </main>
  )
}

function PreviewError({
  projectId,
  message,
  onReload,
}: {
  projectId: string
  message: string
  onReload?: () => void
}) {
  return (
    <Alert variant="destructive" className="max-w-lg">
      <AlertCircleIcon />
      <AlertTitle>{onReload ? "应用预览出错" : "应用编译失败"}</AlertTitle>
      <AlertDescription className="max-h-[40dvh] overflow-auto wrap-anywhere whitespace-pre-wrap">
        {message}
      </AlertDescription>
      <div className="col-start-2 mt-3 flex flex-wrap gap-2">
        {onReload && (
          <Button onClick={onReload}>
            <RefreshCwIcon data-icon="inline-start" />
            重新加载
          </Button>
        )}
        <WorkspaceLink projectId={projectId} />
      </div>
    </Alert>
  )
}

function PreviewPage() {
  const { projectId, title, version } = Route.useLoaderData()
  const [attempt, setAttempt] = useState(0)
  if (!version) return <PreviewEmpty projectId={projectId} />
  if (version.compileError || version.js === null) {
    return (
      <main className="flex min-h-dvh items-center justify-center p-4">
        <PreviewError
          projectId={projectId}
          message={version.compileError || "无法编译应用。"}
        />
      </main>
    )
  }
  return (
    <PreviewFrame
      key={`${version.id}-${attempt}`}
      projectId={projectId}
      title={title}
      js={version.js}
      css={version.css}
      onReload={() => setAttempt((value) => value + 1)}
    />
  )
}

function PreviewFrame({
  projectId,
  title,
  js,
  css,
  onReload,
}: {
  projectId: string
  title: string
  js: string
  css: string
  onReload: () => void
}) {
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const [srcDoc, setSrcDoc] = useState<string>()
  const [ready, setReady] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [warning, setWarning] = useState<string | null>(null)

  useEffect(() => {
    const frame = mountStandalonePreview({
      projectId,
      js,
      css,
      iframe: () => iframeRef.current,
      onReady: () => setReady(true),
      onError: setError,
      onWarning: setWarning,
    })
    setSrcDoc(frame.srcDoc)
    return frame.dispose
  }, [projectId, js, css])

  return (
    <main className="relative h-dvh w-screen overflow-hidden bg-background">
      {srcDoc && (
        <iframe
          ref={iframeRef}
          title={title}
          sandbox="allow-scripts allow-forms"
          referrerPolicy="no-referrer"
          srcDoc={srcDoc}
          className="block size-full border-0"
        />
      )}
      {!ready && !error && (
        <div className="pointer-events-none absolute inset-0 grid place-items-center">
          <Spinner aria-label="正在加载应用" />
        </div>
      )}
      {error && (
        <div className="absolute inset-x-4 top-4 mx-auto max-w-lg">
          <PreviewError
            projectId={projectId}
            message={error}
            onReload={onReload}
          />
        </div>
      )}
      {warning && (
        <div className="absolute inset-x-4 bottom-4 mx-auto max-w-sm">
          <Alert>
            <AlertCircleIcon />
            <AlertTitle>{warning}</AlertTitle>
            <AlertDescription>
              请检查浏览器的本地存储权限和可用空间。
            </AlertDescription>
            <AlertAction>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="关闭提醒"
                onClick={() => setWarning(null)}
              >
                <XIcon />
              </Button>
            </AlertAction>
          </Alert>
        </div>
      )}
    </main>
  )
}
