ALTER TABLE "vendors" ADD COLUMN "workspace_id" text DEFAULT 'vendor-watch-default' NOT NULL;--> statement-breakpoint
ALTER TABLE "vendor_sources" DROP CONSTRAINT "vendor_sources_url_unique";--> statement-breakpoint
ALTER TABLE "notification_preferences" ADD COLUMN "workspace_id" text DEFAULT 'vendor-watch-default' NOT NULL;--> statement-breakpoint
ALTER TABLE "notification_deliveries" ADD COLUMN "workspace_id" text DEFAULT 'vendor-watch-default' NOT NULL;--> statement-breakpoint
ALTER TABLE "vendors" DROP CONSTRAINT "vendors_slug_unique";--> statement-breakpoint
CREATE UNIQUE INDEX "vendors_workspace_slug_unique" ON "vendors" USING btree ("workspace_id","slug");--> statement-breakpoint
CREATE UNIQUE INDEX "notification_preferences_workspace_unique" ON "notification_preferences" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "notification_deliveries_workspace_sent_at_index" ON "notification_deliveries" USING btree ("workspace_id","sent_at");