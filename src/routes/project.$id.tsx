import { createFileRoute } from "@tanstack/react-router"

export const Route = createFileRoute("/project/$id")({
  component: ProjectWorkspacePlaceholder,
})

function ProjectWorkspacePlaceholder() {
  const { id } = Route.useParams()
  return (
    <main className="flex min-h-svh items-center justify-center p-6 text-sm text-muted-foreground">
      正在初始化工作台 {id}...
    </main>
  )
}
