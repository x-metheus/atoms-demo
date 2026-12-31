import { createServerFn } from "@tanstack/react-start"
import {
  getRequestHeaders,
  setResponseHeader,
} from "@tanstack/react-start/server"
import { getSessionFromHeaders } from "@/db/auth.server"
import type { AuthUser } from "@/types"

export type AuthState =
  | { status: "authenticated"; user: AuthUser }
  | { status: "unauthenticated" }
  | { status: "unavailable" }

export const getAuthState = createServerFn({ method: "GET" }).handler(
  async (): Promise<AuthState> => {
    setResponseHeader("Cache-Control", "no-store")
    try {
      const session = await getSessionFromHeaders(getRequestHeaders())
      return session
        ? { status: "authenticated", user: session.user }
        : { status: "unauthenticated" }
    } catch {
      return { status: "unavailable" }
    }
  }
)
