import process from "node:process"
import { attachDatabasePool } from "@vercel/functions"
import { config as loadDotenv } from "dotenv"
import type { NodePgDatabase } from "drizzle-orm/node-postgres"
import { drizzle } from "drizzle-orm/node-postgres"
import { Pool } from "pg"
import * as schema from "./schema.ts"

export type Database = NodePgDatabase<typeof schema>

export class DatabaseNotConfiguredError extends Error {
  readonly code = "DATABASE_UNCONFIGURED"

  constructor(message = "DATABASE_URL environment variable is not configured") {
    super(message)
    this.name = "DatabaseNotConfiguredError"
  }
}

type DbSingletonState = {
  envLoaded: boolean
  pool: Pool | null
  db: Database | null
}

const GLOBAL_DB_KEY = "__atomsDemoDbSingleton__"

function getState(): DbSingletonState {
  const g = globalThis as Record<string, unknown>
  let state = g[GLOBAL_DB_KEY] as DbSingletonState | undefined
  if (!state) {
    state = { envLoaded: false, pool: null, db: null }
    g[GLOBAL_DB_KEY] = state
  }
  return state
}

function ensureLocalEnvLoaded(): void {
  const state = getState()
  if (state.envLoaded || process.env.VERCEL) {
    return
  }
  state.envLoaded = true
  if (!process.env.DATABASE_URL) {
    loadDotenv({ path: ".env.local", override: false, quiet: true })
  }
}

const DEPRECATED_SSL_MODES = new Set(["prefer", "require", "verify-ca"])

export function normalizeDatabaseUrl(connectionString: string): string {
  let url: URL
  try {
    url = new URL(connectionString)
  } catch {
    return connectionString
  }
  if (url.searchParams.get("uselibpqcompat") === "true") {
    return connectionString
  }
  const sslmode = url.searchParams.get("sslmode")
  if (!sslmode || !DEPRECATED_SSL_MODES.has(sslmode)) {
    return connectionString
  }
  url.searchParams.set("sslmode", "verify-full")
  return url.toString()
}

export function getPool(): Pool {
  ensureLocalEnvLoaded()
  const state = getState()
  if (state.pool) {
    return state.pool
  }

  const connectionString = process.env.DATABASE_URL
  if (!connectionString) {
    throw new DatabaseNotConfiguredError()
  }

  const pool = new Pool({
    connectionString: normalizeDatabaseUrl(connectionString),
    max: 3,
    idleTimeoutMillis: 5000,
    connectionTimeoutMillis: 10000,
  })

  if (process.env.VERCEL) {
    attachDatabasePool(pool)
  }

  state.pool = pool
  return pool
}

export function getDb(): Database {
  const state = getState()
  if (state.db) {
    return state.db
  }

  const pool = getPool()
  const db = drizzle(pool, { schema })
  state.db = db
  return db
}

export type DbHealthStatus = "connected" | "unconfigured" | "error"

export async function checkDbHealth(): Promise<DbHealthStatus> {
  ensureLocalEnvLoaded()
  if (!process.env.DATABASE_URL) {
    return "unconfigured"
  }

  try {
    const pool = getPool()
    await pool.query("SELECT 1")
    return "connected"
  } catch {
    return "error"
  }
}
