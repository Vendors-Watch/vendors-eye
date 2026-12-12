ALTER TABLE "changes" ALTER COLUMN "summary" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "changes" ALTER COLUMN "category" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "changes" ALTER COLUMN "severity" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "changes" ALTER COLUMN "score" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "changes" ALTER COLUMN "confidence" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "changes" ALTER COLUMN "why_it_matters" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "changes" ALTER COLUMN "recommendation" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "changes" ALTER COLUMN "impacted_areas" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "changes" ALTER COLUMN "score_breakdown" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "changes" ADD COLUMN "analysis_status" text DEFAULT 'pending' NOT NULL;--> statement-breakpoint
ALTER TABLE "changes" ADD COLUMN "analysis_error" text;--> statement-breakpoint
ALTER TABLE "changes" ADD COLUMN "analyzed_at" timestamp with time zone;--> statement-breakpoint
UPDATE "changes"
SET
  "summary" = NULL,
  "category" = NULL,
  "severity" = NULL,
  "score" = NULL,
  "confidence" = NULL,
  "why_it_matters" = NULL,
  "recommendation" = NULL,
  "impacted_areas" = NULL,
  "score_breakdown" = NULL,
  "analysis_status" = 'pending';