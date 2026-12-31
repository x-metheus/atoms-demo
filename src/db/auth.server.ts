const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const SAFE_HTTP_METHODS = new Set(["GET", "HEAD", "OPTIONS"])

export function isValidUuid(value: string): boolean {
  return UUID_PATTERN.test(value)
}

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
