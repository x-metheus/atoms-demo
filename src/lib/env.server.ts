import process from "node:process"
import { config as loadDotenv } from "dotenv"

export class ModelUnavailableError extends Error {
  readonly code = "MODEL_UNAVAILABLE"

  constructor(message = "模型服务未配置或暂不可用，请检查服务端环境变量。") {
    super(message)
    this.name = "ModelUnavailableError"
  }
}

export type ModelEnvConfig = {
  baseURL: string
  apiKey: string
  modelId: string
}

const GLOBAL_ENV_KEY = "__atomsDemoModelEnvLoaded__"

function ensureLocalEnvLoaded(): void {
  if (process.env.VERCEL || process.env.NODE_ENV === "production") {
    return
  }
  const g = globalThis as Record<string, unknown>
  if (g[GLOBAL_ENV_KEY]) {
    return
  }
  g[GLOBAL_ENV_KEY] = true
  if (
    !process.env.MODEL_BASE_URL ||
    !process.env.MODEL_API_KEY ||
    !process.env.MODEL_ID
  ) {
    loadDotenv({ path: ".env.local", override: false, quiet: true })
  }
}

export function isModelConfigured(): boolean {
  ensureLocalEnvLoaded()
  return Boolean(
    process.env.MODEL_BASE_URL?.trim() &&
      process.env.MODEL_API_KEY?.trim() &&
      process.env.MODEL_ID?.trim()
  )
}

export function getModelEnv(): ModelEnvConfig {
  ensureLocalEnvLoaded()
  const baseURL = process.env.MODEL_BASE_URL?.trim()
  const apiKey = process.env.MODEL_API_KEY?.trim()
  const modelId = process.env.MODEL_ID?.trim()

  if (!baseURL || !apiKey || !modelId) {
    throw new ModelUnavailableError()
  }

  return { baseURL, apiKey, modelId }
}

export function isComponentsFeatureEnabled(): boolean {
  ensureLocalEnvLoaded()
  return process.env.ATOMS_ENABLE_COMPONENTS !== "false"
}
