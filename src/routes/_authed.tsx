import { createFileRoute, Outlet, redirect } from "@tanstack/react-router"
import { getAuthState } from "@/lib/auth-fn"
import { sanitizeRedirectPath } from "@/lib/utils"

export const Route = createFileRoute("/_authed")({
  beforeLoad: async ({ location }) => {
    const auth = await getAuthState()
    if (auth.status !== "authenticated") {
      throw redirect({
        to: "/login",
        search: { redirect: sanitizeRedirectPath(location.href) },
      })
    }
    return { user: auth.user }
  },
  component: Outlet,
})
