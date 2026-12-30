import { createFileRoute } from "@tanstack/react-router"
import { isValidUuid, resolveVisitor } from "@/db/auth.server"
import {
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

        const visitor = resolveVisitor(request)
        if (visitor.isNew) {
          return errorResponse(404, "PROJECT_NOT_FOUND", "Project not found", {
            setCookieHeader: visitor.setCookieHeader,
          })
        }

        try {
          const detail = await getProjectDetail({
            visitorId: visitor.visitorId,
            projectId: params.id,
            versionId,
            requestId,
          })

          if (!detail) {
            return errorResponse(404, "PROJECT_NOT_FOUND", "Project not found")
          }

          return jsonResponse(
            {
              visitorScope: visitor.visitorScope,
              ...detail,
            },
            { status: 200 }
          )
        } catch (error) {
          return mapErrorToResponse(error)
        }
      },
    },
  },
})
