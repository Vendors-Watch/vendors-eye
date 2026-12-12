CREATE TABLE "vendor_watch_platform_user_suspensions" (
	"user_id" text PRIMARY KEY NOT NULL,
	"actor_user_id" text NOT NULL,
	"reason" text NOT NULL,
	"suspended_at" timestamp with time zone DEFAULT now() NOT NULL
);
