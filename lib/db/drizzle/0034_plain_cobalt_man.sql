CREATE TABLE "analysis_fallback_alert_states" (
	"id" serial PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"provider" text NOT NULL,
	"fallback_count" integer DEFAULT 0 NOT NULL,
	"window_started_at" timestamp with time zone NOT NULL,
	"last_fallback_at" timestamp with time zone NOT NULL,
	"last_notified_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "analysis_fallback_alert_states" ADD CONSTRAINT "analysis_fallback_alert_states_workspace_id_vendor_watch_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."vendor_watch_workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "analysis_fallback_alert_states_workspace_provider_unique" ON "analysis_fallback_alert_states" USING btree ("workspace_id","provider");