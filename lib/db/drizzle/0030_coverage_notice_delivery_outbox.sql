CREATE TABLE "vendor_watch_coverage_notice_deliveries" (
	"id" serial PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"event_id" text NOT NULL,
	"recipient_email" text NOT NULL,
	"subject" text NOT NULL,
	"email_payload" jsonb NOT NULL,
	"idempotency_key" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"failure_reason" text,
	"provider_message_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"accepted_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "vendor_watch_coverage_notice_deliveries" ADD CONSTRAINT "vendor_watch_coverage_notice_deliveries_workspace_id_vendor_watch_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."vendor_watch_workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "vendor_watch_coverage_notice_deliveries_workspace_event_recipient_unique" ON "vendor_watch_coverage_notice_deliveries" USING btree ("workspace_id","event_id","recipient_email");--> statement-breakpoint
CREATE INDEX "vendor_watch_coverage_notice_deliveries_retry_index" ON "vendor_watch_coverage_notice_deliveries" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE INDEX "vendor_watch_coverage_notice_deliveries_workspace_created_at_index" ON "vendor_watch_coverage_notice_deliveries" USING btree ("workspace_id","created_at");