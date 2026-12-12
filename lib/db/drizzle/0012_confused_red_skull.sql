CREATE TABLE "workspace_exposure_profiles" (
	"id" serial PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"company_name" text DEFAULT '' NOT NULL,
	"environment" text DEFAULT 'production' NOT NULL,
	"data_types" text[] DEFAULT '{}' NOT NULL,
	"traffic_tier" text DEFAULT 'medium' NOT NULL,
	"fallback_provider" text,
	"onboarding_complete" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
ALTER TABLE "workspace_exposure_profiles" ADD CONSTRAINT "workspace_exposure_profiles_workspace_id_vendor_watch_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."vendor_watch_workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "workspace_exposure_profiles_workspace_unique" ON "workspace_exposure_profiles" USING btree ("workspace_id");