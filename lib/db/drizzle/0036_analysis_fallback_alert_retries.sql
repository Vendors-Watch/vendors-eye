ALTER TABLE "analysis_fallback_alert_states" ADD COLUMN "retry_payload" jsonb;--> statement-breakpoint
ALTER TABLE "analysis_fallback_alert_states" ADD COLUMN "retry_idempotency_key" text;--> statement-breakpoint
ALTER TABLE "analysis_fallback_alert_states" ADD COLUMN "retry_attempt_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "analysis_fallback_alert_states" ADD COLUMN "retry_last_attempt_at" timestamp with time zone;