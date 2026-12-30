import { createFileRoute } from "@tanstack/react-router"
import { errorResponse } from "@/db/versions.server"

export const Route = createFileRoute("/api/chat")({
  server: {
    handlers: {
      POST: async () =>
        errorResponse(501, "NOT_IMPLEMENTED", "Chat route pending Wave 1 T1"),
    },
  },
})
