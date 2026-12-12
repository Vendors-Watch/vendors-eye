ALTER TABLE "vendor_watch_invitations" ADD COLUMN "revoked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "vendor_watch_invitations" ADD COLUMN "revoked_by" text;