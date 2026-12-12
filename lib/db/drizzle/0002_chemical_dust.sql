CREATE TABLE "notification_deliveries" (
	"id" serial PRIMARY KEY NOT NULL,
	"type" text NOT NULL,
	"status" text NOT NULL,
	"recipient_email" text NOT NULL,
	"change_id" integer,
	"subject" text NOT NULL,
	"score" integer,
	"evidence_url" text,
	"effective_date" date,
	"recommendation" text,
	"summary" jsonb,
	"sent_at" timestamp with time zone DEFAULT now() NOT NULL,
	"failure_reason" text
);
--> statement-breakpoint
CREATE TABLE "notification_preferences" (
	"id" serial PRIMARY KEY NOT NULL,
	"notification_email" text NOT NULL,
	"urgent_alerts_enabled" boolean DEFAULT true NOT NULL,
	"weekly_digest_enabled" boolean DEFAULT true NOT NULL,
	"urgent_threshold" integer DEFAULT 75 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "notification_deliveries" ADD CONSTRAINT "notification_deliveries_change_id_changes_id_fk" FOREIGN KEY ("change_id") REFERENCES "public"."changes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "notification_deliveries_change_type_unique" ON "notification_deliveries" USING btree ("change_id","type");