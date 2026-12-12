ALTER TABLE "notification_deliveries" ADD COLUMN "provider_message_id" text;--> statement-breakpoint
ALTER TABLE "notification_deliveries" ADD COLUMN "attempt_count" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
UPDATE "notification_deliveries" SET "status" = 'accepted' WHERE "status" = 'sent';