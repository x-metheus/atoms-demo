export { cn } from "cn"

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isValidUuid(value: string): boolean {
  return UUID_PATTERN.test(value)
}

export function sanitizeRedirectPath(raw: unknown): string {
  if (typeof raw !== "string" || !raw.startsWith("/") || raw.startsWith("//")) {
    return "/"
  }

  const base = "https://localhost"
  const url = URL.parse(raw, base)
  if (
    !url ||
    url.origin !== base ||
    url.pathname === "/login" ||
    url.pathname.startsWith("/login/")
  ) {
    return "/"
  }
  return raw
}
