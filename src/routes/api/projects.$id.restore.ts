import { createFileRoute } from "@tanstack/react-router"
import { assertSameOrigin, requireApiSession } from "../../db/auth.server.ts"
import {
  createRestoreProposal,
  errorResponse,
  jsonResponse,
  mapErrorToResponse,
  readJsonBody,
  restoreBodySchema,
} from "../../db/versions.server.ts"
import { isValidUuid } from "../../lib/utils.ts"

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

        try {
          const session = await requireApiSession(request)
          if (!session.ok) return session.response

          if (!isValidUuid(params.id))
            return errorResponse(
              400,
              "INVALID_PROJECT_ID",
              "Project id must be a valid UUID"
            )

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
            userId: session.user.id,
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
