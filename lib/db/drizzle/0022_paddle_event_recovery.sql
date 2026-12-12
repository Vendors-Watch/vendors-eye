ALTER TABLE "vendor_watch_paddle_events" ADD COLUMN "ignore_reason" text;--> statement-breakpoint
ALTER TABLE "vendor_watch_paddle_events" ADD COLUMN "event_data" jsonb;