ALTER TABLE "changes" ADD COLUMN "analysis_attempts" jsonb DEFAULT '[]'::jsonb NOT NULL;
