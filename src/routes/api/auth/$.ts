import { createFileRoute } from "@tanstack/react-router"
import { assertSameOrigin, getAuth } from "@/db/auth.server"

async function handleAuth({
  request,
}: {
  request: Request
}): Promise<Response> {
  const origin = assertSameOrigin(request)
  if (!origin.ok) {
    return Response.json(
      {
        error: {
          code: origin.reason,
          message: "Cross-origin request rejected",
        },
      },
      { status: 403, headers: { "Cache-Control": "no-store" } }
    )
  }

  try {
    const response = await getAuth().handler(request)
    // Better Auth can turn database errors into HTTP responses internally.
    if (response.status < 500) {
      return response
    }
  } catch (error) {
    console.error(
      "Auth service unavailable",
      error instanceof Error ? error.name : "Unknown error"
    )
  }
  return Response.json(
    {
      error: {
        code: "SERVICE_UNAVAILABLE",
        message: "登录服务暂时不可用，请稍后重试。",
      },
    },
    { status: 503, headers: { "Cache-Control": "no-store" } }
  )
}

export const Route = createFileRoute("/api/auth/$")({
  server: { handlers: { GET: handleAuth, POST: handleAuth } },
})
