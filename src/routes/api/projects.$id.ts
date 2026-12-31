import { createFileRoute } from "@tanstack/react-router"
import { assertSameOrigin, isValidUuid } from "@/db/auth.server"
import {
  deleteProject,
  errorResponse,
  getProjectDetail,
  jsonResponse,
  mapErrorToResponse,
} from "@/db/versions.server"

export const Route = createFileRoute("/api/projects/$id")({
  server: {
    handlers: {
      GET: async ({ request, params }) => {
        if (!isValidUuid(params.id)) {
          return errorResponse(
            400,
            "INVALID_PROJECT_ID",
            "Project id must be a valid UUID"
          )
        }

        const url = new URL(request.url)
        const versionId = url.searchParams.get("versionId")
        const requestId = url.searchParams.get("requestId")

        if (versionId !== null && !isValidUuid(versionId)) {
          return errorResponse(
            400,
            "INVALID_VERSION_ID",
            "versionId must be a valid UUID"
          )
        }
        if (requestId !== null && !isValidUuid(requestId)) {
          return errorResponse(
            400,
            "INVALID_REQUEST_ID",
            "requestId must be a valid UUID"
          )
        }

        try {
          const detail = await getProjectDetail({
            projectId: params.id,
            versionId,
            requestId,
          })

          if (!detail) {
            return errorResponse(404, "PROJECT_NOT_FOUND", "Project not found")
          }

          return jsonResponse(detail, { status: 200 })
        } catch (error) {
          return mapErrorToResponse(error)
        }
      },

      DELETE: async ({ request, params }) => {
        const originCheck = assertSameOrigin(request)
        if (!originCheck.ok) {
          return errorResponse(
            403,
            originCheck.reason,
            "Cross-origin request rejected"
          )
        }
        if (!isValidUuid(params.id)) {
          return errorResponse(
            400,
            "INVALID_PROJECT_ID",
            "Project id must be a valid UUID"
          )
        }

        try {
          const deleted = await deleteProject({ projectId: params.id })
          if (!deleted) {
            return errorResponse(404, "PROJECT_NOT_FOUND", "Project not found")
          }
          return new Response(null, {
            status: 204,
            headers: { "Cache-Control": "no-store" },
          })
        } catch (error) {
          return mapErrorToResponse(error)
        }
      },
    },
  },
})
