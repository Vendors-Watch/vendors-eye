CREATE TABLE "change_impact_history" (
  "id" serial PRIMARY KEY NOT NULL,
  "workspace_id" text DEFAULT 'vendor-watch-default' NOT NULL,
  "change_id" integer NOT NULL,
  "version" integer NOT NULL,
  "actor_user_id" text,
  "actor_display_name" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "before_state" jsonb NOT NULL,
  "after_state" jsonb NOT NULL
);
--> statement-breakpoint
CREATE INDEX "change_impact_history_workspace_change_created_index"
  ON "change_impact_history" ("workspace_id", "change_id", "created_at");