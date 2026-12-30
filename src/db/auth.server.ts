import { Buffer } from "node:buffer"
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto"
import process from "node:process"
import { config as loadDotenv } from "dotenv"

export const VISITOR_COOKIE_NAME = "atoms_vid"
export const VISITOR_COOKIE_MAX_AGE_SECONDS = 15552000 // 180 days

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const SAFE_HTTP_METHODS = new Set(["GET", "HEAD", "OPTIONS"])

const LOCAL_DEV_FALLBACK_SECRET =
  "atoms-demo-local-dev-visitor-cookie-secret-do-not-use-in-production"

type AuthSingletonState = {
  envLoaded: boolean
  warnedFallback: boolean
}

const GLOBAL_AUTH_KEY = "__atomsDemoAuthSingleton__"

function getAuthState(): AuthSingletonState {
  const g = globalThis as Record<string, unknown>
  let state = g[GLOBAL_AUTH_KEY] as AuthSingletonState | undefined
  if (!state) {
    state = { envLoaded: false, warnedFallback: false }
    g[GLOBAL_AUTH_KEY] = state
  }
  return state
}

function ensureLocalAuthEnvLoaded(): void {
  const state = getAuthState()
  if (
    state.envLoaded ||
    process.env.VERCEL ||
    process.env.NODE_ENV === "production"
  ) {
    return
  }
  state.envLoaded = true
  if (!process.env.VISITOR_COOKIE_SECRET) {
    loadDotenv({ path: ".env.local", override: false, quiet: true })
  }
}

export function isValidUuid(value: string): boolean {
  return UUID_PATTERN.test(value)
}

export function getVisitorCookieSecret(): string {
  ensureLocalAuthEnvLoaded()
  const configured = process.env.VISITOR_COOKIE_SECRET?.trim()
  if (configured) {
    return configured
  }

  const isProdOrVercel =
    process.env.NODE_ENV === "production" || Boolean(process.env.VERCEL)
  if (isProdOrVercel) {
    throw new Error(
      "VISITOR_COOKIE_SECRET environment variable is required in production"
    )
  }

  const state = getAuthState()
  if (!state.warnedFallback) {
    state.warnedFallback = true
    console.warn(
      "[atoms-demo] VISITOR_COOKIE_SECRET is not set; using local development fallback secret."
    )
  }
  return LOCAL_DEV_FALLBACK_SECRET
}

export function signVisitorId(visitorId: string, secret: string): string {
  if (!isValidUuid(visitorId)) {
    throw new Error("visitorId must be a valid UUID")
  }
  if (!secret) {
    throw new Error("secret must be non-empty")
  }
  const signature = createHmac("sha256", secret)
    .update(visitorId)
    .digest("base64url")
  return `${visitorId}.${signature}`
}

export function verifyVisitorToken(
  token: string,
  secret: string
): string | null {
  if (!token || !secret) {
    return null
  }
  const dotIndex = token.indexOf(".")
  if (dotIndex <= 0 || token.indexOf(".", dotIndex + 1) !== -1) {
    return null
  }

  const visitorId = token.slice(0, dotIndex)
  const providedSig = token.slice(dotIndex + 1)
  if (!providedSig || !isValidUuid(visitorId)) {
    return null
  }

  const expectedSig = createHmac("sha256", secret)
    .update(visitorId)
    .digest("base64url")

  const providedBuf = Buffer.from(providedSig, "utf8")
  const expectedBuf = Buffer.from(expectedSig, "utf8")
  if (providedBuf.length !== expectedBuf.length) {
    return null
  }
  if (!timingSafeEqual(providedBuf, expectedBuf)) {
    return null
  }

  return visitorId
}

export function deriveVisitorScope(visitorId: string, secret: string): string {
  if (!visitorId || !secret) {
    throw new Error("visitorId and secret must be non-empty")
  }
  return createHmac("sha256", secret)
    .update(`scope:${visitorId}`)
    .digest("hex")
    .slice(0, 16)
}

export function formatVisitorCookie(token: string, isSecure: boolean): string {
  const parts = [
    `${VISITOR_COOKIE_NAME}=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${VISITOR_COOKIE_MAX_AGE_SECONDS}`,
  ]
  if (isSecure) {
    parts.push("Secure")
  }
  return parts.join("; ")
}

export function parseCookieHeader(
  cookieHeader: string | null
): Record<string, string> {
  const cookies: Record<string, string> = {}
  if (!cookieHeader) {
    return cookies
  }
  for (const segment of cookieHeader.split(";")) {
    const eqIndex = segment.indexOf("=")
    if (eqIndex <= 0) {
      continue
    }
    const name = segment.slice(0, eqIndex).trim()
    const rawValue = segment.slice(eqIndex + 1).trim()
    if (!name) {
      continue
    }
    try {
      cookies[name] = decodeURIComponent(rawValue)
    } catch {
      cookies[name] = rawValue
    }
  }
  return cookies
}

function firstForwardedValue(headerValue: string | null): string | null {
  if (!headerValue) {
    return null
  }
  const first = headerValue.split(",")[0]?.trim()
  return first || null
}

export function isRequestSecure(request: Request): boolean {
  const forwardedProto = firstForwardedValue(
    request.headers.get("x-forwarded-proto")
  )?.toLowerCase()
  if (forwardedProto === "https") {
    return true
  }
  try {
    if (new URL(request.url).protocol === "https:") {
      return true
    }
  } catch {
    // Ignore malformed URL
  }
  return Boolean(process.env.VERCEL)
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

export type ResolvedVisitor = {
  visitorId: string
  visitorScope: string
  setCookieHeader?: string
  isNew: boolean
}

export function requireExistingVisitor(
  request: Request,
  options?: { secret?: string }
): { visitorId: string; visitorScope: string } | null {
  const secret = options?.secret ?? getVisitorCookieSecret()
  const cookies = parseCookieHeader(request.headers.get("cookie"))
  const token = cookies[VISITOR_COOKIE_NAME]
  if (!token) {
    return null
  }
  const visitorId = verifyVisitorToken(token, secret)
  if (!visitorId) {
    return null
  }
  return {
    visitorId,
    visitorScope: deriveVisitorScope(visitorId, secret),
  }
}

export function resolveVisitor(
  request: Request,
  options?: { secret?: string }
): ResolvedVisitor {
  const secret = options?.secret ?? getVisitorCookieSecret()
  const existing = requireExistingVisitor(request, { secret })
  if (existing) {
    return {
      visitorId: existing.visitorId,
      visitorScope: existing.visitorScope,
      isNew: false,
    }
  }

  const visitorId = randomUUID()
  const token = signVisitorId(visitorId, secret)
  const setCookieHeader = formatVisitorCookie(token, isRequestSecure(request))

  return {
    visitorId,
    visitorScope: deriveVisitorScope(visitorId, secret),
    setCookieHeader,
    isNew: true,
  }
}
