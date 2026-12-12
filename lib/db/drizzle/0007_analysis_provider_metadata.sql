ALTER TABLE "changes" ADD COLUMN IF NOT EXISTS "analysis_provider" text;--> statement-breakpoint
ALTER TABLE "changes" ADD COLUMN IF NOT EXISTS "analysis_model" text;