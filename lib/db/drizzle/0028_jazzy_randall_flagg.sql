CREATE TABLE "vendor_watch_scan_provider_selections" (
	"workspace_id" text PRIMARY KEY NOT NULL,
	"provider_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
