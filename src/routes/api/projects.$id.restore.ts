import { createFileRoute } from "@tanstack/react-router"
import {
  assertSameOrigin,
  isValidUuid,
  requireExistingVisitor,
} from "../../db/auth.server.ts"
import {
  createRestoreProposal,
  errorResponse,
  jsonResponse,
  mapErrorToResponse,
  readJsonBody,
  restoreBodySchema,
} from "../../db/versions.server.ts"

export const Route = createFileRoute("/api/projects/$id/restore")({
  server: {
    handlers: {
      POST: async ({ request, params }) => {
        const origin = assertSameOrigin(request)
        if (!origin.ok)
          return errorResponse(
            403,
            origin.reason,
            "Cross-origin request rejected"
          )
        if (!isValidUuid(params.id))
          return errorResponse(
            400,
            "INVALID_PROJECT_ID",
            "Project id must be a valid UUID"
          )

        try {
          const visitor = requireExistingVisitor(request)
          if (!visitor)
            return errorResponse(404, "PROJECT_NOT_FOUND", "Project not found")
          const parsed = restoreBodySchema.safeParse(
            await readJsonBody(request, 4096)
          )
          if (!parsed.success)
            return errorResponse(
              400,
              "INVALID_REQUEST_BODY",
              "Invalid version restore payload"
            )

          const result = await createRestoreProposal({
            visitorId: visitor.visitorId,
            projectId: params.id,
            ...parsed.data,
          })
          return jsonResponse(result, { status: 200 })
        } catch (error) {
          return mapErrorToResponse(error)
        }
      },
    },
  },
})
