import {
  createFileRoute,
  redirect,
  type SearchSchemaInput,
} from "@tanstack/react-router"
import { AtomIcon, CircleAlertIcon, DatabaseZapIcon } from "lucide-react"
import { useState } from "react"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Spinner } from "@/components/ui/spinner"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { authClient } from "@/lib/auth-client"
import { getAuthState } from "@/lib/auth-fn"
import { sanitizeRedirectPath } from "@/lib/utils"

export const Route = createFileRoute("/login")({
  validateSearch: (
    search: SearchSchemaInput & { redirect?: string }
  ): { redirect: string } => ({
    redirect: sanitizeRedirectPath(search.redirect),
  }),
  beforeLoad: async ({ search }) => {
    const auth = await getAuthState()
    if (auth.status === "authenticated")
      throw redirect({ href: search.redirect })
    return { authAvailable: auth.status !== "unavailable" }
  },
  head: () => ({ meta: [{ title: "登录 · Atoms Demo" }] }),
  component: LoginPage,
})

const unavailableMessage =
  "登录服务暂时不可用，请检查数据库与认证配置后刷新页面。"

function authErrorMessage(code?: string) {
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
    case "SERVICE_UNAVAILABLE":
      return unavailableMessage
    default:
      return "操作失败，请稍后重试。"
  }
}

function LoginPage() {
  const { authAvailable } = Route.useRouteContext()
  const { redirect } = Route.useSearch()
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const disabled = submitting || !authAvailable

  async function submit(form: HTMLFormElement, register: boolean) {
    if (disabled) return
    const data = new FormData(form)
    const name = String(data.get("name") ?? "")
    const email = String(data.get("email") ?? "")
    const password = String(data.get("password") ?? "")
    if (register && !name.trim()) {
      setError("请输入姓名。")
      return
    }
    setSubmitting(true)
    setError(null)
    try {
      const result = register
        ? await authClient.signUp.email({
            name: name.trim(),
            email: email.trim(),
            password,
          })
        : await authClient.signIn.email({ email: email.trim(), password })
      if (!result.error) {
        window.location.assign(redirect)
        return
      }
      setError(authErrorMessage(result.error.code))
    } catch {
      setError("无法连接登录服务，请检查网络后重试。")
    }
    setSubmitting(false)
  }

  function renderPanel(mode: "login" | "register") {
    const register = mode === "register"
    const action = register ? "注册" : "登录"
    return (
      <TabsContent value={mode}>
        <form
          method="post"
          onSubmit={(event) => {
            event.preventDefault()
            void submit(event.currentTarget, register)
          }}
        >
          <FieldGroup>
            {register && (
              <Field data-disabled={disabled}>
                <FieldLabel htmlFor="register-name">姓名</FieldLabel>
                <Input
                  id="register-name"
                  name="name"
                  type="text"
                  autoComplete="name"
                  required
                  disabled={disabled}
                />
              </Field>
            )}
            <Field data-disabled={disabled}>
              <FieldLabel htmlFor={`${mode}-email`}>邮箱</FieldLabel>
              <Input
                id={`${mode}-email`}
                name="email"
                type="email"
                autoComplete="email"
                required
                disabled={disabled}
              />
            </Field>
            <Field data-disabled={disabled}>
              <FieldLabel htmlFor={`${mode}-password`}>密码</FieldLabel>
              <Input
                id={`${mode}-password`}
                name="password"
                type="password"
                autoComplete={register ? "new-password" : "current-password"}
                minLength={register ? 8 : undefined}
                aria-describedby={register ? "password-hint" : undefined}
                required
                disabled={disabled}
              />
              {register && (
                <FieldDescription id="password-hint">
                  密码至少 8 位
                </FieldDescription>
              )}
            </Field>
            {error && (
              <Alert variant="destructive">
                <CircleAlertIcon />
                <AlertTitle>{action}失败</AlertTitle>
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            )}
            <Button type="submit" disabled={disabled}>
              {submitting && (
                <Spinner data-icon="inline-start" aria-hidden="true" />
              )}
              {submitting ? `正在${action}` : action}
            </Button>
          </FieldGroup>
        </form>
      </TabsContent>
    )
  }

  return (
    <main className="flex min-h-svh items-center justify-center bg-muted/40 p-4">
      <Card className="w-full max-w-sm">
        <CardHeader>
          <CardTitle>
            <h1 className="flex items-center gap-2">
              <AtomIcon aria-hidden="true" />
              Atoms Demo
            </h1>
          </CardTitle>
          <CardDescription>登录或注册后，创建和管理你的应用。</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {!authAvailable && (
            <Alert variant="destructive">
              <DatabaseZapIcon />
              <AlertTitle>暂时无法登录或注册</AlertTitle>
              <AlertDescription>{unavailableMessage}</AlertDescription>
            </Alert>
          )}
          <Tabs
            defaultValue="login"
            onValueChange={() => setError(null)}
            className="gap-5"
          >
            <TabsList className="w-full" aria-label="账户操作">
              <TabsTrigger value="login" disabled={submitting}>
                登录
              </TabsTrigger>
              <TabsTrigger value="register" disabled={submitting}>
                注册
              </TabsTrigger>
            </TabsList>
            {renderPanel("login")}
            {renderPanel("register")}
          </Tabs>
        </CardContent>
      </Card>
    </main>
  )
}
