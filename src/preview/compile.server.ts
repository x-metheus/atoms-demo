import { transformSync } from "oxc-transform"
import { validateFullAppFiles } from "../editor/validation.ts"
import type { AppFiles } from "../types/index.ts"

type CompiledApp = { ok: true; js: string; css: string }
type CompileResult = CompiledApp | { ok: false; message: string }

function compile(files: AppFiles): CompileResult {
  try {
    const validation = validateFullAppFiles(files)
    if (!validation.ok)
      return { ok: false, message: validation.diagnostic.message }
    const output = transformSync("App.jsx", files["App.jsx"], {
      jsx: { runtime: "classic" },
      target: "es2020",
    })
    if (output.errors.length)
      return { ok: false, message: output.errors[0].message }
    return { ok: true, js: output.code, css: files["styles.css"] }
  } catch {
    return { ok: false, message: "无法编译应用，请检查 App.jsx。" }
  }
}

export function createStandaloneCompiler({
  maxEntries = 128,
}: {
  maxEntries?: number
} = {}) {
  const cache = new Map<string, CompiledApp>()
  return (files: AppFiles, cacheKey?: string): CompileResult => {
    if (!cacheKey?.trim() || maxEntries <= 0) return compile(files)
    // Version IDs are immutable. Map iteration runs from least to most recent.
    const hit = cache.get(cacheKey)
    if (hit) {
      cache.delete(cacheKey)
      cache.set(cacheKey, hit)
      return hit
    }
    const result = compile(files)
    if (result.ok) {
      cache.set(cacheKey, result)
      if (cache.size > maxEntries) {
        const oldest = cache.keys().next()
        if (!oldest.done) cache.delete(oldest.value)
      }
    }
    return result
  }
}

export const compileStandaloneApp = createStandaloneCompiler()
export default compileStandaloneApp
