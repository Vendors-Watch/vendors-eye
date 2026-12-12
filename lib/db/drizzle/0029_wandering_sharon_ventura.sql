ALTER TABLE "vendor_watch_scan_runs" ADD COLUMN "scanned_providers" jsonb;--> statement-breakpoint
ALTER TABLE "vendor_watch_scan_runs" ADD COLUMN "excluded_providers" jsonb;