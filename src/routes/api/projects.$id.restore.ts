import { createFileRoute } from "@tanstack/react-router"
import { errorResponse } from "@/db/versions.server"

export const Route = createFileRoute("/api/projects/$id/restore")({
  server: {
    handlers: {
      POST: async () =>
        errorResponse(
          501,
          "NOT_IMPLEMENTED",
          "Restore route pending Wave 3 P1-A"
        ),
    },
  },
})
