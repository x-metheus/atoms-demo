import {
  createFileRoute,
  Link,
  lazyRouteComponent,
  notFound,
  redirect,
  useLocation,
} from "@tanstack/react-router"
import { createClientOnlyFn, createServerFn } from "@tanstack/react-start"
import {
  getRequestHeaders,
  setResponseHeader,
} from "@tanstack/react-start/server"
import { cn } from "cn"
import {
  ArrowLeftIcon,
  FolderSearchIcon,
  MessageSquareTextIcon,
  MonitorIcon,
} from "lucide-react"
import {
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react"
import { ChatPanel } from "@/components/chat"
import { Button } from "@/components/ui/button"
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { Separator } from "@/components/ui/separator"
import { Skeleton } from "@/components/ui/skeleton"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import type * as CodePaneModule from "@/components/workspace/CodePane"
import { PreviewStage } from "@/components/workspace/PreviewStage"
import { WorkspaceToolbar } from "@/components/workspace/WorkspaceToolbar"
import {
  buildComponentTarget,
  consumePendingPrompt,
  createWorkspaceController,
  getVersionLabel,
} from "@/components/workspace/workspace-state"
import { getSessionFromHeaders } from "@/db/auth.server"
import { getProjectDetail } from "@/db/versions.server"
import { isComponentsFeatureEnabled, isModelConfigured } from "@/lib/env.server"
import { isValidUuid, sanitizeRedirectPath } from "@/lib/utils"
import type {
  ComponentMapping,
  PreviewPromotionHandle,
  WorkspaceMode,
} from "@/types"

// Shiki is only needed when the user opens Code. Keep it out of SSR and preview startup.
const CodePane = lazyRouteComponent(
  createClientOnlyFn(
    import.meta.glob<typeof CodePaneModule>(
      "../../components/workspace/CodePane.tsx"
    )["../../components/workspace/CodePane.tsx"]
  ),
  "CodePane"
)

const getWorkspaceData = createServerFn({ method: "GET" })
  .validator((data: { projectId: string }) => {
    if (typeof data?.projectId !== "string" || !isValidUuid(data.projectId))
      throw notFound()
    return data
  })
  .handler(async ({ data: { projectId } }) => {
    setResponseHeader("Cache-Control", "no-store")
    const session = await getSessionFromHeaders(getRequestHeaders())
    if (!session) {
      throw redirect({
        to: "/login",
        search: { redirect: sanitizeRedirectPath(`/project/${projectId}`) },
      })
    }
    const detail = await getProjectDetail({
      userId: session.user.id,
      projectId,
    })
    if (!detail) throw notFound()
    return {
      detail,
      modelConfigured: isModelConfigured(),
      componentsEnabled: isComponentsFeatureEnabled(),
    }
  })

export const Route = createFileRoute("/_authed/project/$id")({
  loader: ({ params }) => getWorkspaceData({ data: { projectId: params.id } }),
  gcTime: 0,
  pendingComponent: () => (
    <main
      aria-label="正在加载工作台"
      aria-busy="true"
      className="flex h-dvh gap-4 p-4"
    >
      <Skeleton className="hidden w-1/3 lg:block" />
      <Skeleton className="flex-1" />
    </main>
  ),
  notFoundComponent: () => (
    <main className="flex min-h-svh items-center p-6">
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <FolderSearchIcon />
          </EmptyMedia>
          <EmptyTitle>
            <h1>找不到项目</h1>
          </EmptyTitle>
          <EmptyDescription>
            请检查链接，或返回首页从最近项目中打开。
          </EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button render={<Link to="/" />} nativeButton={false}>
            <ArrowLeftIcon data-icon="inline-start" />
            返回首页
          </Button>
        </EmptyContent>
      </Empty>
    </main>
  ),
  component: ProjectPage,
})

function ProjectPage() {
  const data = Route.useLoaderData()
  return <Workspace key={data.detail.project.id} data={data} />
}

function Workspace({
  data,
}: {
  data: Awaited<ReturnType<typeof getWorkspaceData>>
}) {
  const { user } = Route.useRouteContext()
  const { detail, modelConfigured, componentsEnabled } = data
  const { project } = detail
  const promotionRef = useRef<PreviewPromotionHandle>(null)
  const [workspace] = useState(() =>
    createWorkspaceController(data, promotionRef, undefined, {
      onUnauthorized: () =>
        window.location.assign(
          `/login?redirect=${encodeURIComponent(`/project/${project.id}`)}`
        ),
    })
  )
  const view = useSyncExternalStore(
    workspace.subscribe,
    workspace.getSnapshot,
    workspace.getSnapshot
  )
  const [mode, setMode] = useState<WorkspaceMode>("preview")
  const [pane, setPane] = useState("chat")
  const [readOnly, setReadOnly] = useState(false)
  const openView = useCallback((next: "preview" | "code") => {
    setMode(next)
    setPane("preview")
  }, [])
  // Promotion publishes the new index before the controller changes versions.
  const [index, setIndex] = useState<{
    versionId: string | null
    componentIndex: ComponentMapping[]
  } | null>(null)
  const pendingPrompt = useLocation({
    select: (location) => location.state.pendingPrompt,
  })
  const initial = useRef<{ pendingPrompt: typeof pendingPrompt } | null>({
    pendingPrompt,
  })

  useEffect(() => {
    let mounted = true
    // Consume the handoff only after StrictMode's setup/cleanup probe.
    queueMicrotask(() => {
      if (!mounted || !initial.current) return
      const prompt = consumePendingPrompt(
        project.id,
        window,
        initial.current.pendingPrompt
      )
      initial.current = null
      void workspace.start(prompt)
    })
    return () => {
      mounted = false
      workspace.dispose()
    }
  }, [project.id, workspace])

  return (
    <main className="flex h-dvh min-w-0 flex-col overflow-hidden">
      <div className="flex justify-center p-2 lg:hidden">
        <ToggleGroup
          aria-label="工作区"
          variant="outline"
          spacing={0}
          value={[pane]}
          onValueChange={([next]) => {
            if (next) setPane(next)
          }}
        >
          <ToggleGroupItem value="chat">
            <MessageSquareTextIcon data-icon="inline-start" />
            对话
          </ToggleGroupItem>
          <ToggleGroupItem value="preview">
            <MonitorIcon data-icon="inline-start" />
            预览
          </ToggleGroupItem>
        </ToggleGroup>
      </div>
      <div className="relative flex min-h-0 min-w-0 flex-1">
        <div
          className={cn(
            "absolute inset-0 min-w-0 lg:static lg:w-[35%] lg:max-w-[460px] lg:min-w-[340px] lg:shrink-0",
            pane !== "chat" && "max-lg:pointer-events-none max-lg:invisible"
          )}
        >
          <ChatPanel
            messages={view.messages}
            projectTitle={view.projectTitle}
            versions={view.versions}
            activeVersionId={view.activeVersionId}
            mode={mode}
            onOpenView={openView}
            onRestoreVersion={workspace.restoreVersion}
            stageStatus={view.stageStatus}
            activeRequestId={view.activeRequestId}
            isBusy={
              view.activeRequestId !== null && view.stageStatus !== "error"
            }
            modelConfigured={modelConfigured}
            readOnly={readOnly}
            onReadOnlyChange={setReadOnly}
            selectedTarget={view.selectedTarget}
            onClearSelection={() => workspace.selectTarget(null)}
            pendingSave={view.pendingSave}
            canRetryGenerate={view.canRetryGenerate}
            errorBanner={view.errorBanner}
            onSend={(message) => void workspace.send(message, readOnly)}
            onCancel={workspace.cancel}
            onRetrySave={workspace.retrySave}
            onRetryGenerate={() => void workspace.retryGenerate(readOnly)}
          />
        </div>
        <Separator orientation="vertical" className="hidden lg:block" />
        <div
          className={cn(
            "absolute inset-0 flex min-w-0 flex-1 flex-col lg:static",
            pane !== "preview" && "max-lg:pointer-events-none max-lg:invisible"
          )}
        >
          <WorkspaceToolbar
            user={user}
            projectId={project.id}
            projectTitle={view.projectTitle}
            versionLabel={getVersionLabel(view.versions, view.activeVersionId)}
            versions={view.versions}
            activeVersionId={view.activeVersionId}
            onRestoreVersion={(id) => void workspace.restoreVersion(id)}
            isBusy={view.activeRequestId !== null}
            mode={mode}
            onModeChange={setMode}
            stageStatus={view.stageStatus}
            hasFiles={!!view.activeFiles}
            canSelect={!!view.activeFiles}
          />
          <Separator />
          <div className="relative min-h-0 min-w-0 flex-1">
            {/* Keep both frames measurable even while chat or source covers them. */}
            <div
              className={cn(
                "absolute inset-0",
                mode === "code" && "pointer-events-none invisible"
              )}
            >
              <PreviewStage
                projectId={project.id}
                mode={mode}
                activeVersionId={view.activeVersionId}
                activeFiles={view.activeFiles}
                candidate={view.activeCandidate}
                selectedTarget={view.selectedTarget}
                includeComponents={componentsEnabled}
                onIndexUpdated={({ versionId, componentIndex }) =>
                  setIndex({ versionId, componentIndex })
                }
                promotionRef={promotionRef}
                onSelectTarget={(target) => {
                  workspace.selectTarget(target)
                  if (target) setPane("chat")
                }}
                onCandidateReady={workspace.candidateReady}
                onCandidateCodeError={workspace.candidateCodeError}
                onCandidateInfraError={workspace.failCandidate}
                onCandidateTimeout={workspace.failCandidate}
              />
            </div>
            {mode === "code" && (
              <div className="absolute inset-0">
                <Suspense fallback={<Skeleton className="size-full" />}>
                  <CodePane
                    key={view.activeVersionId}
                    files={view.activeFiles}
                    selectedTarget={view.selectedTarget}
                    componentsEnabled={componentsEnabled}
                    componentIndex={
                      index?.versionId === view.activeVersionId
                        ? index.componentIndex
                        : undefined
                    }
                    onSelectComponent={(component) => {
                      const target = buildComponentTarget(view, component)
                      if (!target) return
                      workspace.selectTarget(target)
                      setPane("chat")
                    }}
                  />
                </Suspense>
              </div>
            )}
          </div>
        </div>
      </div>
    </main>
  )
}
