import { boolean, index, integer, jsonb, pgTable, serial, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { changesTable, vendorWatchWorkspacesTable } from "./vendor-watch";

export const slackIntegrationsTable = pgTable("slack_integrations", {
  workspaceId: text("workspace_id").primaryKey().references(() => vendorWatchWorkspacesTable.id, { onDelete: "cascade" }),
  teamId: text("team_id"),
  teamName: text("team_name"),
  botUserId: text("bot_user_id"),
  encryptedToken: text("encrypted_token"),
  encryptedRefreshToken: text("encrypted_refresh_token"),
  tokenExpiresAt: timestamp("token_expires_at", { withTimezone: true }),
  status: text("status").$type<"connected" | "disconnected" | "reauth_required">().notNull().default("disconnected"),
  appOrigin: text("app_origin").notNull(),
  channelId: text("channel_id"),
  channelName: text("channel_name"),
  criticalEnabled: boolean("critical_enabled").notNull().default(true),
  highEnabled: boolean("high_enabled").notNull().default(true),
  mediumEnabled: boolean("medium_enabled").notNull().default(false),
  lowEnabled: boolean("low_enabled").notNull().default(false),
  weeklyDigestEnabled: boolean("weekly_digest_enabled").notNull().default(true),
  connectedBy: text("connected_by").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const slackOAuthStatesTable = pgTable("slack_oauth_states", {
  stateHash: text("state_hash").primaryKey(),
  workspaceId: text("workspace_id").notNull().references(() => vendorWatchWorkspacesTable.id, { onDelete: "cascade" }),
  userId: text("user_id").notNull(),
  appOrigin: text("app_origin").notNull(),
  redirectUri: text("redirect_uri").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
});

export const slackDeliveriesTable = pgTable("slack_notification_deliveries", {
  id: serial("id").primaryKey(),
  workspaceId: text("workspace_id").notNull().references(() => vendorWatchWorkspacesTable.id, { onDelete: "cascade" }),
  eventKey: text("event_key").notNull(),
  changeId: integer("change_id").references(() => changesTable.id, { onDelete: "cascade" }),
  channelId: text("channel_id").notNull(),
  channelName: text("channel_name"),
  type: text("type").$type<"change_alert" | "weekly_digest" | "test">().notNull(),
  status: text("status").$type<"pending" | "accepted" | "failed" | "unknown" | "cancelled">().notNull().default("pending"),
  payload: jsonb("payload").$type<{ text: string; blocks: unknown[] }>().notNull(),
  clientMessageId: text("client_message_id").notNull(),
  providerMessageId: text("provider_message_id"),
  attemptCount: integer("attempt_count").notNull().default(0),
  failureReason: text("failure_reason"),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  eventUnique: uniqueIndex("slack_deliveries_event_channel_unique").on(table.workspaceId, table.eventKey, table.channelId),
  retryIndex: index("slack_deliveries_retry_index").on(table.workspaceId, table.status, table.nextAttemptAt),
}));
