import process from "node:process"
import { betterAuth } from "better-auth"
import { drizzleAdapter } from "better-auth/adapters/drizzle"
import { tanstackStartCookies } from "better-auth/tanstack-start"
import { config as loadDotenv } from "dotenv"
import type { AuthUser } from "../types/api.ts"
import { getDb } from "./client.server.ts"
import * as schema from "./schema.ts"

export class AuthNotConfiguredError extends Error {
  readonly code = "AUTH_UNCONFIGURED"

  constructor(
    message = "BETTER_AUTH_SECRET environment variable is not configured"
  ) {
    super(message)
    this.name = "AuthNotConfiguredError"
  }
}

function createAuth() {
  if (
    !process.env.BETTER_AUTH_SECRET &&
    !process.env.VERCEL &&
    process.env.NODE_ENV !== "production"
  ) {
    loadDotenv({ path: ".env.local", override: false, quiet: true })
  }
  const secret = process.env.BETTER_AUTH_SECRET
  if (!secret?.trim()) {
    throw new AuthNotConfiguredError()
  }

  const allowedHosts = new Set([
    "localhost:3000",
    "127.0.0.1:3000",
    "*.vercel.app",
  ])
  const url = URL.parse(process.env.BETTER_AUTH_URL ?? "")
  let fallback = "http://localhost:3000"
  if (url && (url.protocol === "http:" || url.protocol === "https:")) {
    allowedHosts.add(url.host)
    fallback = url.origin
  }

  return betterAuth({
    database: drizzleAdapter(getDb(), { provider: "pg", schema }),
    secret,
    baseURL: { allowedHosts: [...allowedHosts], fallback },
    emailAndPassword: { enabled: true, autoSignIn: true },
    session: { cookieCache: { enabled: true, maxAge: 300 } },
    plugins: [tanstackStartCookies()],
  })
}

export function getAuth() {
  const state = globalThis as typeof globalThis & {
    __atomsDemoAuthSingleton__?: ReturnType<typeof createAuth>
  }
  state.__atomsDemoAuthSingleton__ ??= createAuth()
  return state.__atomsDemoAuthSingleton__
}

export async function getSessionFromHeaders(
  headers: Headers
): Promise<{ user: AuthUser } | null> {
  const session = await getAuth().api.getSession({ headers })
  if (!session) {
    return null
  }
  const { id, email, name } = session.user
  return { user: { id, email, name } }
}

export async function requireApiSession(
  request: Request
): Promise<{ ok: true; user: AuthUser } | { ok: false; response: Response }> {
  const session = await getSessionFromHeaders(request.headers)
  if (session) {
    return { ok: true, user: session.user }
  }
  return {
    ok: false,
    response: Response.json(
      { error: { code: "UNAUTHORIZED", message: "请先登录后再继续操作。" } },
      { status: 401, headers: { "Cache-Control": "no-store" } }
    ),
  }
}

const SAFE_HTTP_METHODS = new Set(["GET", "HEAD", "OPTIONS"])

function firstForwardedValue(headerValue: string | null): string | null {
  if (!headerValue) {
    return null
  }
  const first = headerValue.split(",")[0]?.trim()
  return first || null
}

function deriveExpectedOrigin(request: Request): string | null {
  let urlOrigin: URL | null = null
  try {
    urlOrigin = new URL(request.url)
  } catch {
    urlOrigin = null
  }

  const rawForwardedProto = firstForwardedValue(
    request.headers.get("x-forwarded-proto")
  )?.toLowerCase()
  const proto =
    rawForwardedProto === "http" || rawForwardedProto === "https"
      ? rawForwardedProto
      : urlOrigin?.protocol.replace(/:$/, "")

  const host =
    firstForwardedValue(request.headers.get("x-forwarded-host")) ??
    firstForwardedValue(request.headers.get("host")) ??
    urlOrigin?.host

  if (!proto || !host) {
    return null
  }

  try {
    return new URL(`${proto}://${host}`).origin
  } catch {
    return null
  }
}

export function assertSameOrigin(
  request: Request
): { ok: true } | { ok: false; reason: string } {
  const method = request.method.toUpperCase()
  if (SAFE_HTTP_METHODS.has(method)) {
    return { ok: true }
  }

  const expectedOrigin = deriveExpectedOrigin(request)
  if (!expectedOrigin) {
    return { ok: false, reason: "INVALID_EXPECTED_ORIGIN" }
  }

  const originHeader = request.headers.get("origin")
  if (originHeader !== null) {
    const trimmed = originHeader.trim()
    if (!trimmed || trimmed === "null") {
      return { ok: false, reason: "ORIGIN_MISMATCH" }
    }
    try {
      const actualOrigin = new URL(trimmed).origin
      if (actualOrigin === expectedOrigin) {
        return { ok: true }
      }
      return { ok: false, reason: "ORIGIN_MISMATCH" }
    } catch {
      return { ok: false, reason: "ORIGIN_MISMATCH" }
    }
  }

  const refererHeader = request.headers.get("referer")
  if (refererHeader !== null) {
    const trimmed = refererHeader.trim()
    if (!trimmed) {
      return { ok: false, reason: "REFERER_MISMATCH" }
    }
    try {
      const refererOrigin = new URL(trimmed).origin
      if (refererOrigin === expectedOrigin) {
        return { ok: true }
      }
      return { ok: false, reason: "REFERER_MISMATCH" }
    } catch {
      return { ok: false, reason: "REFERER_MISMATCH" }
    }
  }

  return { ok: false, reason: "MISSING_ORIGIN" }
}
