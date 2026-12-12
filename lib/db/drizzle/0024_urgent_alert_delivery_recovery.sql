CREATE TABLE "urgent_alert_delivery_recoveries" (
	"id" serial PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"change_id" integer NOT NULL,
	"recipient_email" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"email_payload" jsonb NOT NULL,
	"score" integer,
	"evidence_url" text,
	"effective_date" date,
	"recommendation" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"provider_message_id" text,
	"accepted_at" timestamp with time zone,
	"attempt_count" integer DEFAULT 1 NOT NULL,
	"last_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"failure_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "urgent_alert_delivery_recoveries_workspace_change_unique" ON "urgent_alert_delivery_recoveries" USING btree ("workspace_id","change_id");--> statement-breakpoint
CREATE INDEX "urgent_alert_delivery_recoveries_workspace_retry_index" ON "urgent_alert_delivery_recoveries" USING btree ("workspace_id","status","last_attempt_at");