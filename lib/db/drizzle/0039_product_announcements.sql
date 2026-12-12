CREATE TABLE "product_announcements" (
	"id" text PRIMARY KEY NOT NULL,
	"title" text NOT NULL,
	"message" text NOT NULL,
	"href" text NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"published_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
INSERT INTO "product_announcements" (
  "id", "title", "message", "href", "status", "published_at"
) VALUES (
  'workspace-inbox-launch-2026-11',
  'Workspace notifications are here',
  'Track pending change reviews and mapped-model deadlines in one workspace-scoped inbox.',
  '/app/updates#workspace-inbox-launch-2026-11',
  'published',
  '2026-11-28T12:00:00.000Z'
);
