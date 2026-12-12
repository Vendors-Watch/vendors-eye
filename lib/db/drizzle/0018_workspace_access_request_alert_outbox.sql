CREATE TABLE "vendor_watch_access_request_alert_deliveries" (
	"id" serial PRIMARY KEY NOT NULL,
	"job_id" integer NOT NULL,
	"recipient_email" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"failure_reason" text,
	"provider_message_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "vendor_watch_access_request_alert_jobs" (
	"id" serial PRIMARY KEY NOT NULL,
	"access_request_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"requests_url" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"failure_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "vendor_watch_access_request_alert_deliveries" ADD CONSTRAINT "vendor_watch_access_request_alert_deliveries_job_id_vendor_watch_access_request_alert_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."vendor_watch_access_request_alert_jobs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vendor_watch_access_request_alert_jobs" ADD CONSTRAINT "vendor_watch_access_request_alert_jobs_access_request_id_vendor_watch_workspace_access_requests_id_fk" FOREIGN KEY ("access_request_id") REFERENCES "public"."vendor_watch_workspace_access_requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vendor_watch_access_request_alert_jobs" ADD CONSTRAINT "vendor_watch_access_request_alert_jobs_workspace_id_vendor_watch_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."vendor_watch_workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "vendor_watch_access_request_alert_deliveries_job_recipient_unique" ON "vendor_watch_access_request_alert_deliveries" USING btree ("job_id","recipient_email");--> statement-breakpoint
CREATE INDEX "vendor_watch_access_request_alert_deliveries_due_index" ON "vendor_watch_access_request_alert_deliveries" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE UNIQUE INDEX "vendor_watch_access_request_alert_jobs_request_unique" ON "vendor_watch_access_request_alert_jobs" USING btree ("access_request_id");--> statement-breakpoint
CREATE INDEX "vendor_watch_access_request_alert_jobs_due_index" ON "vendor_watch_access_request_alert_jobs" USING btree ("status","next_attempt_at");--> statement-breakpoint