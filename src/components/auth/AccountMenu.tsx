import { LogOutIcon, UserIcon } from "lucide-react"
import { useState } from "react"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Spinner } from "@/components/ui/spinner"
import { authClient } from "@/lib/auth-client"
import type { AuthUser } from "@/types"

export function AccountMenu({ user }: { user: AuthUser }) {
  const [signingOut, setSigningOut] = useState(false)
  const [failed, setFailed] = useState(false)

  async function signOut() {
    if (signingOut) return
    setSigningOut(true)
    setFailed(false)
    try {
      const result = await authClient.signOut()
      if (!result.error) {
        window.location.assign("/login")
        return
      }
    } catch {
      // The session may still be active. Keep the menu open for another attempt.
    }
    setFailed(true)
    setSigningOut(false)
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={<Button variant="ghost" size="sm" />}
        aria-label={`账户菜单，${user.name}`}
      >
        <UserIcon data-icon="inline-start" aria-hidden="true" />
        <span className="max-w-16 truncate sm:max-w-28">{user.name}</span>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="w-60 max-w-(--available-width)"
      >
        <DropdownMenuGroup>
          <DropdownMenuLabel className="flex flex-col gap-1 wrap-anywhere">
            <span className="font-medium text-foreground">{user.name}</span>
            <span>{user.email}</span>
          </DropdownMenuLabel>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            variant="destructive"
            closeOnClick={false}
            disabled={signingOut}
            onClick={signOut}
          >
            {signingOut ? (
              <Spinner aria-hidden="true" />
            ) : (
              <LogOutIcon aria-hidden="true" />
            )}
            {signingOut ? "正在退出" : "退出登录"}
          </DropdownMenuItem>
          {failed && (
            <p role="alert" className="px-2 py-1 text-xs text-destructive">
              退出登录失败，请重试。
            </p>
          )}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
