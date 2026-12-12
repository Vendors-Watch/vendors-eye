ALTER TABLE "vendor_watch_members"
  ADD CONSTRAINT "vendor_watch_members_workspace_user_unique"
  UNIQUE USING INDEX "vendor_watch_members_workspace_user_unique";
--> statement-breakpoint
ALTER TABLE "vendors"
  ADD CONSTRAINT "vendors_workspace_id_unique" UNIQUE ("id", "workspace_id");
--> statement-breakpoint
CREATE TABLE "services" (
  "id" serial PRIMARY KEY NOT NULL,
  "workspace_id" text DEFAULT 'vendor-watch-default' NOT NULL,
  "name" text NOT NULL,
  "description" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "services_workspace_id_unique" UNIQUE ("id", "workspace_id")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "services_workspace_name_unique" ON "services" ("workspace_id", "name");
--> statement-breakpoint
CREATE TABLE "service_vendor_dependencies" (
  "workspace_id" text DEFAULT 'vendor-watch-default' NOT NULL,
  "service_id" integer NOT NULL,
  "vendor_id" integer NOT NULL,
  CONSTRAINT "service_vendor_dependencies_pk" PRIMARY KEY ("workspace_id", "service_id", "vendor_id"),
  CONSTRAINT "service_vendor_dependencies_service_workspace_fk"
    FOREIGN KEY ("service_id", "workspace_id") REFERENCES "services" ("id", "workspace_id")
);
--> statement-breakpoint
CREATE INDEX "service_vendor_dependencies_vendor_index"
  ON "service_vendor_dependencies" ("workspace_id", "vendor_id");
--> statement-breakpoint
CREATE TABLE "change_impacts" (
  "change_id" integer PRIMARY KEY NOT NULL REFERENCES "changes" ("id"),
  "workspace_id" text DEFAULT 'vendor-watch-default' NOT NULL,
  "owner_user_id" text,
  "decision" text,
  "mitigation" text,
  "version" integer DEFAULT 1 NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_by" text,
  CONSTRAINT "change_impacts_workspace_change_unique" UNIQUE ("change_id", "workspace_id")
);
--> statement-breakpoint
CREATE INDEX "change_impacts_workspace_index" ON "change_impacts" ("workspace_id");
--> statement-breakpoint
CREATE TABLE "impacted_services" (
  "workspace_id" text DEFAULT 'vendor-watch-default' NOT NULL,
  "change_id" integer NOT NULL,
  "service_id" integer NOT NULL,
  CONSTRAINT "impacted_services_pk" PRIMARY KEY ("workspace_id", "change_id", "service_id"),
  CONSTRAINT "impacted_services_impact_workspace_fk"
    FOREIGN KEY ("change_id", "workspace_id")
    REFERENCES "change_impacts" ("change_id", "workspace_id"),
  CONSTRAINT "impacted_services_service_workspace_fk"
    FOREIGN KEY ("service_id", "workspace_id")
    REFERENCES "services" ("id", "workspace_id")
);
--> statement-breakpoint
CREATE INDEX "impacted_services_service_index" ON "impacted_services" ("workspace_id", "service_id");