import { createFileRoute } from "@tanstack/react-router"
import { assertSameOrigin, resolveVisitor } from "@/db/auth.server"
import {
  createProject,
  createProjectBodySchema,
  errorResponse,
  jsonResponse,
  listProjects,
  mapErrorToResponse,
} from "@/db/versions.server"

export const Route = createFileRoute("/api/projects")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const visitor = resolveVisitor(request)
        try {
          const url = new URL(request.url)
          const cursor = url.searchParams.get("cursor")
          const rawLimit = url.searchParams.get("limit")

          let limit: number | undefined
          if (rawLimit !== null) {
            if (!/^\d+$/.test(rawLimit)) {
              return errorResponse(
                400,
                "INVALID_LIMIT",
                "limit must be a positive integer",
                { setCookieHeader: visitor.setCookieHeader }
              )
            }
            limit = Number.parseInt(rawLimit, 10)
          }

          const result = await listProjects({
            visitorId: visitor.visitorId,
            cursor,
            limit,
          })

          return jsonResponse(
            {
              visitorScope: visitor.visitorScope,
              projects: result.projects,
              nextCursor: result.nextCursor,
            },
            { status: 200, setCookieHeader: visitor.setCookieHeader }
          )
        } catch (error) {
          return mapErrorToResponse(error, {
            setCookieHeader: visitor.setCookieHeader,
          })
        }
      },

      POST: async ({ request }) => {
        const originCheck = assertSameOrigin(request)
        if (!originCheck.ok) {
          return errorResponse(
            403,
            originCheck.reason,
            "Cross-origin request rejected"
          )
        }

        let rawBody: unknown = {}
        try {
          const rawText = await request.text()
          if (rawText.trim().length > 0) {
            rawBody = JSON.parse(rawText) as unknown
          }
        } catch {
          return errorResponse(
            400,
            "INVALID_JSON",
            "Request body must be valid JSON"
          )
        }

        const parsed = createProjectBodySchema.safeParse(rawBody)
        if (!parsed.success) {
          const firstIssue = parsed.error.issues.at(0)
          return errorResponse(
            400,
            "INVALID_REQUEST_BODY",
            firstIssue?.message ?? "Invalid project creation payload"
          )
        }

        const visitor = resolveVisitor(request)
        try {
          const project = await createProject({
            visitorId: visitor.visitorId,
            title: parsed.data.title,
            seedId: parsed.data.seedId,
          })

          return jsonResponse(
            {
              project,
              visitorScope: visitor.visitorScope,
            },
            { status: 201, setCookieHeader: visitor.setCookieHeader }
          )
        } catch (error) {
          return mapErrorToResponse(error, {
            setCookieHeader: visitor.setCookieHeader,
          })
        }
      },
    },
  },
})
