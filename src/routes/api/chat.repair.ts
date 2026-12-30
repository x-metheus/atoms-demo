import { createFileRoute } from "@tanstack/react-router"
import { handleChatPost } from "@/agent/agent.server"

export const Route = createFileRoute("/api/chat/repair")({
  server: {
    handlers: {
      POST: ({ request }) => handleChatPost(request, "repair"),
    },
  },
})
