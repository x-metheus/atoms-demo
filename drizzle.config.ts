import process from "node:process"
import { config as loadDotenv } from "dotenv"
import { defineConfig } from "drizzle-kit"
import { normalizeDatabaseUrl } from "./src/db/client.server.ts"

loadDotenv({ path: ".env.local", override: false, quiet: true })

const databaseUrl = process.env.DATABASE_URL_UNPOOLED

if (!databaseUrl) {
  throw new Error(
    "DATABASE_URL_UNPOOLED is required for drizzle-kit. Set it in your environment or .env.local."
  )
}

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema.ts",
  out: "./drizzle",
  dbCredentials: {
    url: normalizeDatabaseUrl(databaseUrl),
  },
})
