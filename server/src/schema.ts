import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const modelMeta = sqliteTable("model_meta", {
  id: integer("id").primaryKey(),
  name: text("name").notNull(),
  source: text("source", { enum: ["sample", "custom"] }).notNull(),
  blobPrefix: text("blob_prefix").notNull(),
  chunks: integer("chunks").notNull(),
  size: integer("size").notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const turns = sqliteTable("turns", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  role: text("role", { enum: ["user", "assistant", "action"] }).notNull(),
  text: text("text").notNull(),
  emotion: text("emotion"),
  actionName: text("action_name"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});
