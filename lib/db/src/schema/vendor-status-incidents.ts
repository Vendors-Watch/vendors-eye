import {
  index,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { vendorsTable, vendorSourcesTable } from "./vendor-watch";

export type VendorStatusIncidentUpdate = {
  id: string;
  status: string;
  body: string;
  createdAt: string | null;
};

export const vendorStatusIncidentsTable = pgTable(
  "vendor_status_incidents",
  {
    id: serial("id").primaryKey(),
    vendorId: integer("vendor_id")
      .notNull()
      .references(() => vendorsTable.id),
    sourceId: integer("source_id")
      .notNull()
      .references(() => vendorSourcesTable.id),
    incidentIdentity: text("incident_identity").notNull(),
    kind: text("kind").$type<"incident" | "maintenance">().notNull(),
    eventType: text("event_type")
      .$type<"new" | "update" | "resolved" | "maintenance">()
      .notNull(),
    lifecycle: text("lifecycle").notNull(),
    title: text("title").notNull(),
    summary: text("summary").notNull(),
    impact: text("impact"),
    startedAt: timestamp("started_at", { withTimezone: true }),
    providerUpdatedAt: timestamp("provider_updated_at", { withTimezone: true }),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    sourceUrl: text("source_url").notNull(),
    updates: jsonb("updates").$type<VendorStatusIncidentUpdate[]>().notNull().default([]),
    detectedAt: timestamp("detected_at", { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    sourceIncidentUnique: uniqueIndex("vendor_status_incidents_source_identity_unique").on(
      table.sourceId,
      table.incidentIdentity,
    ),
    vendorDetectedAtIndex: index("vendor_status_incidents_vendor_detected_at_index").on(
      table.vendorId,
      table.detectedAt,
    ),
  }),
);

export type VendorStatusIncident = typeof vendorStatusIncidentsTable.$inferSelect;
