import { createAuthClient } from "better-auth/react"

export const authClient = createAuthClient()

export const authUnavailableMessage =
  "登录服务暂时不可用，请检查数据库与认证配置后刷新页面。"

export function authErrorMessage({
  code,
  status,
}: {
  code?: string
  status: number
}) {
  if (status >= 500 || code === "SERVICE_UNAVAILABLE") {
    return authUnavailableMessage
  }
  switch (code) {
    case "INVALID_EMAIL_OR_PASSWORD":
      return "邮箱或密码不正确。"
    case "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL":
    case "USER_ALREADY_EXISTS":
      return "该邮箱已注册，请直接登录或使用其他邮箱。"
    case "PASSWORD_TOO_SHORT":
      return "密码至少 8 位。"
    case "PASSWORD_TOO_LONG":
      return "密码过长，请使用更短的密码。"
    case "INVALID_EMAIL":
      return "请输入有效的邮箱地址。"
    default:
      return "操作失败，请稍后重试。"
  }
}
