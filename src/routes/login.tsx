import {
  createFileRoute,
  redirect,
  type SearchSchemaInput,
} from "@tanstack/react-router"
import {
  AtomIcon,
  CircleAlertIcon,
  DatabaseZapIcon,
  SparklesIcon,
} from "lucide-react"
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
import { Separator } from "@/components/ui/separator"
import { Spinner } from "@/components/ui/spinner"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import {
  authClient,
  authErrorMessage,
  authUnavailableMessage,
} from "@/lib/auth-client"
import { getAuthState } from "@/lib/auth-fn"
import { sanitizeRedirectPath } from "@/lib/utils"

const DEMO_ACCOUNT = {
  email: "demo@demo.com",
  password: "demodemo",
} as const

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

function LoginPage() {
  const { authAvailable } = Route.useRouteContext()
  const { redirect } = Route.useSearch()
  const [mode, setMode] = useState<"login" | "register">("login")
  const [submitting, setSubmitting] = useState<
    "login" | "register" | "demo" | null
  >(null)
  const [error, setError] = useState<{
    source: "form" | "demo"
    title: string
    message: string
  } | null>(null)
  const isSubmitting = submitting !== null
  const disabled = isSubmitting || !authAvailable

  async function submit(form: HTMLFormElement, register: boolean) {
    if (disabled) return
    const action = register ? "注册" : "登录"
    const data = new FormData(form)
    const name = String(data.get("name") ?? "")
    const email = String(data.get("email") ?? "")
    const password = String(data.get("password") ?? "")
    if (register && !name.trim()) {
      setError({
        source: "form",
        title: `${action}失败`,
        message: "请输入姓名。",
      })
      return
    }
    setSubmitting(register ? "register" : "login")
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
      setError({
        source: "form",
        title: `${action}失败`,
        message: authErrorMessage(result.error),
      })
    } catch {
      setError({
        source: "form",
        title: `${action}失败`,
        message: "无法连接登录服务，请检查网络后重试。",
      })
    }
    setSubmitting(null)
  }

  async function signInDemo() {
    if (disabled) return
    setSubmitting("demo")
    setError(null)
    try {
      const result = await authClient.signIn.email(DEMO_ACCOUNT)
      if (!result.error) {
        window.location.assign(redirect)
        return
      }
      setError({
        source: "demo",
        title: "测试账号登录失败",
        message: authErrorMessage(result.error),
      })
    } catch {
      setError({
        source: "demo",
        title: "测试账号登录失败",
        message: "无法连接登录服务，请检查网络后重试。",
      })
    }
    setSubmitting(null)
  }

  function renderPanel(panel: typeof mode) {
    const register = panel === "register"
    const action = register ? "注册" : "登录"
    const panelSubmitting = submitting === panel
    return (
      <TabsContent value={panel}>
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
              <FieldLabel htmlFor={`${panel}-email`}>邮箱</FieldLabel>
              <Input
                id={`${panel}-email`}
                name="email"
                type="email"
                autoComplete="email"
                required
                disabled={disabled}
              />
            </Field>
            <Field data-disabled={disabled}>
              <FieldLabel htmlFor={`${panel}-password`}>密码</FieldLabel>
              <Input
                id={`${panel}-password`}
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
            {error?.source === "form" && (
              <Alert variant="destructive">
                <CircleAlertIcon />
                <AlertTitle>{error.title}</AlertTitle>
                <AlertDescription>{error.message}</AlertDescription>
              </Alert>
            )}
            <Button type="submit" disabled={disabled}>
              {panelSubmitting && (
                <Spinner data-icon="inline-start" aria-hidden="true" />
              )}
              {panelSubmitting ? `正在${action}` : action}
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
              <AlertDescription>{authUnavailableMessage}</AlertDescription>
            </Alert>
          )}
          <Tabs
            value={mode}
            onValueChange={(next) => {
              if (!isSubmitting && (next === "login" || next === "register")) {
                setMode(next)
                setError(null)
              }
            }}
            className="gap-5"
          >
            <TabsList className="w-full" aria-label="账户操作">
              <TabsTrigger
                value="login"
                disabled={isSubmitting && mode !== "login"}
              >
                登录
              </TabsTrigger>
              <TabsTrigger
                value="register"
                disabled={isSubmitting && mode !== "register"}
              >
                注册
              </TabsTrigger>
            </TabsList>
            {renderPanel("login")}
            {renderPanel("register")}
          </Tabs>
          <div className="flex items-center gap-3 text-xs text-muted-foreground">
            <Separator className="flex-1" />
            <span>或免注册体验</span>
            <Separator className="flex-1" />
          </div>
          <div className="flex flex-col gap-2">
            {error?.source === "demo" && (
              <Alert variant="destructive">
                <CircleAlertIcon />
                <AlertTitle>{error.title}</AlertTitle>
                <AlertDescription>{error.message}</AlertDescription>
              </Alert>
            )}
            <Button
              type="button"
              variant="outline"
              className="w-full cursor-pointer"
              disabled={disabled}
              onClick={() => void signInDemo()}
            >
              {submitting === "demo" ? (
                <Spinner data-icon="inline-start" aria-hidden="true" />
              ) : (
                <SparklesIcon data-icon="inline-start" aria-hidden="true" />
              )}
              {submitting === "demo"
                ? "正在登录测试账号"
                : "一键使用测试账号登录"}
            </Button>
            <p className="text-center text-xs text-muted-foreground">
              测试账号：{DEMO_ACCOUNT.email}，内含预置示例项目
            </p>
          </div>
        </CardContent>
      </Card>
    </main>
  )
}
