import { createFileRoute } from "@tanstack/react-router"
import {
  assertSameOrigin,
  isValidUuid,
  requireExistingVisitor,
} from "@/db/auth.server"
import {
  confirmCandidate,
  confirmVersionBodySchema,
  errorResponse,
  jsonResponse,
  mapErrorToResponse,
} from "@/db/versions.server"

export const Route = createFileRoute("/api/projects/$id/versions")({
  server: {
    handlers: {
      POST: async ({ request, params }) => {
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

        let rawBody: unknown
        try {
          rawBody = (await request.json()) as unknown
        } catch {
          return errorResponse(
            400,
            "INVALID_JSON",
            "Request body must be valid JSON"
          )
        }

        const parsed = confirmVersionBodySchema.safeParse(rawBody)
        if (!parsed.success) {
          const firstIssue = parsed.error.issues.at(0)
          return errorResponse(
            400,
            "INVALID_REQUEST_BODY",
            firstIssue?.message ?? "Invalid version confirmation payload"
          )
        }

        const visitor = requireExistingVisitor(request)
        if (!visitor) {
          return errorResponse(404, "PROJECT_NOT_FOUND", "Project not found")
        }

        try {
          const result = await confirmCandidate({
            visitorId: visitor.visitorId,
            projectId: params.id,
            ref: {
              requestId: parsed.data.requestId,
              baseVersionId: parsed.data.baseVersionId,
              attempt: parsed.data.attempt,
              candidateId: parsed.data.candidateId,
            },
            outcome: parsed.data.outcome,
          })

          if (result.status === "conflict") {
            const message =
              result.code === "VERSION_CONFLICT"
                ? "Project has moved to a newer version"
                : "Candidate is stale or does not match the active request"
            return errorResponse(409, result.code, message, {
              extra: { status: "conflict" },
            })
          }

          return jsonResponse(result, { status: 200 })
        } catch (error) {
          return mapErrorToResponse(error)
        }
      },
    },
  },
})
