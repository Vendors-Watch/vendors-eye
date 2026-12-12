ALTER TABLE "changes" ADD COLUMN IF NOT EXISTS "analysis_started_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "changes" ADD COLUMN IF NOT EXISTS "analysis_recovery_reason" text;