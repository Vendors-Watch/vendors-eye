import { index, integer, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";

export const vendorWatchPasswordCredentialsTable = pgTable(
  "vendor_watch_password_credentials",
  {
    userId: text("user_id").primaryKey(),
    email: text("email").notNull(),
    passwordHash: text("password_hash").notNull(),
    emailVerifiedAt: timestamp("email_verified_at", { withTimezone: true }),
    sessionVersion: integer("session_version").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    emailUnique: uniqueIndex("vendor_watch_password_credentials_email_unique").on(table.email),
  }),
);

export const vendorWatchAuthEmailTokensTable = pgTable(
  "vendor_watch_auth_email_tokens",
  {
    tokenHash: text("token_hash").primaryKey(),
    userId: text("user_id").notNull(),
    email: text("email").notNull(),
    purpose: text("purpose").$type<"verify_email" | "password_reset">().notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    userPurposeCreatedIndex: index("vendor_watch_auth_email_tokens_user_purpose_created_index")
      .on(table.userId, table.purpose, table.createdAt),
    emailPurposeCreatedIndex: index("vendor_watch_auth_email_tokens_email_purpose_created_index")
      .on(table.email, table.purpose, table.createdAt),
  }),
);
