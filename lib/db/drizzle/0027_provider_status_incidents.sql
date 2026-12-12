CREATE TABLE "vendor_status_incidents" (
	"id" serial PRIMARY KEY NOT NULL,
	"vendor_id" integer NOT NULL,
	"source_id" integer NOT NULL,
	"incident_identity" text NOT NULL,
	"kind" text NOT NULL,
	"event_type" text NOT NULL,
	"lifecycle" text NOT NULL,
	"title" text NOT NULL,
	"summary" text NOT NULL,
	"impact" text,
	"started_at" timestamp with time zone,
	"provider_updated_at" timestamp with time zone,
	"resolved_at" timestamp with time zone,
	"source_url" text NOT NULL,
	"updates" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"detected_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "vendor_status_incidents" ADD CONSTRAINT "vendor_status_incidents_vendor_id_vendors_id_fk" FOREIGN KEY ("vendor_id") REFERENCES "public"."vendors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vendor_status_incidents" ADD CONSTRAINT "vendor_status_incidents_source_id_vendor_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."vendor_sources"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "vendor_status_incidents_source_identity_unique" ON "vendor_status_incidents" USING btree ("source_id","incident_identity");--> statement-breakpoint
CREATE INDEX "vendor_status_incidents_vendor_detected_at_index" ON "vendor_status_incidents" USING btree ("vendor_id","detected_at");--> statement-breakpoint