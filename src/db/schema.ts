import { sql } from "drizzle-orm"
import type { AnyPgColumn } from "drizzle-orm/pg-core"
import {
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core"
import type { AppFiles, MessageStatus, StoredMessageParts } from "@/types"
import { user } from "./auth-schema.ts"

export * from "./auth-schema.ts"

export const projects = pgTable(
  "projects",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    currentVersionId: uuid("current_version_id").references(
      (): AnyPgColumn => versions.id,
      { onDelete: "set null" }
    ),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    index("projects_user_updated_idx").on(table.userId, table.updatedAt),
  ]
)

export const versions = pgTable(
  "versions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    parentId: uuid("parent_id").references((): AnyPgColumn => versions.id, {
      onDelete: "set null",
    }),
    requestId: uuid("request_id").notNull(),
    files: jsonb("files").$type<AppFiles>().notNull(),
    summary: text("summary").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("versions_project_request_uidx").on(
      table.projectId,
      table.requestId
    ),
    index("versions_project_created_idx").on(table.projectId, table.createdAt),
  ]
)

export const messages = pgTable(
  "messages",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    requestId: uuid("request_id").notNull(),
    role: text("role").$type<"user" | "assistant">().notNull(),
    parts: jsonb("parts").$type<StoredMessageParts>().notNull(),
    status: text("status").$type<MessageStatus>().notNull(),
    versionId: uuid("version_id").references(() => versions.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("messages_project_request_role_uidx").on(
      table.projectId,
      table.requestId,
      table.role
    ),
    uniqueIndex("messages_one_inflight_per_project_uidx")
      .on(table.projectId)
      .where(sql`role = 'assistant' AND status IN ('generating', 'repairing')`),
  ]
)

export type ProjectRow = typeof projects.$inferSelect
export type NewProjectRow = typeof projects.$inferInsert
export type VersionRow = typeof versions.$inferSelect
export type NewVersionRow = typeof versions.$inferInsert
export type MessageRow = typeof messages.$inferSelect
export type NewMessageRow = typeof messages.$inferInsert
