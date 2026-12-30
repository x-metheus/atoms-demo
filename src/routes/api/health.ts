import type {} from "@tanstack/react-start"
import { createFileRoute } from "@tanstack/react-router"
import { checkDbHealth } from "@/db/client.server"
import { jsonResponse } from "@/db/versions.server"

export const Route = createFileRoute("/api/health")({
  server: {
    handlers: {
      GET: async () => {
        const db = await checkDbHealth()
        return jsonResponse({ ok: true, db }, { status: 200 })
      },
    },
  },
})
