CREATE TABLE "changes" (
	"id" serial PRIMARY KEY NOT NULL,
	"vendor_id" integer NOT NULL,
	"title" text NOT NULL,
	"summary" text NOT NULL,
	"category" text NOT NULL,
	"severity" text NOT NULL,
	"score" integer NOT NULL,
	"status" text DEFAULT 'needs_review' NOT NULL,
	"detected_at" timestamp with time zone DEFAULT now() NOT NULL,
	"effective_date" date,
	"confidence" integer NOT NULL,
	"source_type" text NOT NULL,
	"before_text" text NOT NULL,
	"after_text" text NOT NULL,
	"why_it_matters" text NOT NULL,
	"recommendation" text NOT NULL,
	"evidence_url" text NOT NULL,
	"impacted_areas" text[] NOT NULL,
	"score_breakdown" jsonb NOT NULL,
	"reviewer" text,
	"review_note" text,
	"source_id" integer,
	"before_fingerprint" text,
	"after_fingerprint" text
);
--> statement-breakpoint
CREATE TABLE "exposure_profiles" (
	"id" serial PRIMARY KEY NOT NULL,
	"company_name" text NOT NULL,
	"environment" text NOT NULL,
	"data_types" text[] NOT NULL,
	"traffic_tier" text NOT NULL,
	"fallback_provider" text,
	"onboarding_complete" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "source_snapshots" (
	"id" serial PRIMARY KEY NOT NULL,
	"source_id" integer NOT NULL,
	"fingerprint" text NOT NULL,
	"content" text NOT NULL,
	"fetched_at" timestamp with time zone DEFAULT now() NOT NULL,
	"effective_date" date,
	"normalization_version" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "vendor_sources" (
	"id" serial PRIMARY KEY NOT NULL,
	"vendor_id" integer NOT NULL,
	"name" text NOT NULL,
	"url" text NOT NULL,
	"source_type" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"last_checked" timestamp with time zone,
	"last_error" text,
	CONSTRAINT "vendor_sources_url_unique" UNIQUE("url")
);
--> statement-breakpoint
CREATE TABLE "vendors" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"category" text NOT NULL,
	"description" text NOT NULL,
	"accent" text NOT NULL,
	"monitored" boolean DEFAULT true NOT NULL,
	"source_count" integer DEFAULT 0 NOT NULL,
	"last_checked" timestamp with time zone DEFAULT now() NOT NULL,
	"change_count" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "vendors_slug_unique" UNIQUE("slug")
);
--> statement-breakpoint
ALTER TABLE "changes" ADD CONSTRAINT "changes_vendor_id_vendors_id_fk" FOREIGN KEY ("vendor_id") REFERENCES "public"."vendors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "changes" ADD CONSTRAINT "changes_source_id_vendor_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."vendor_sources"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_snapshots" ADD CONSTRAINT "source_snapshots_source_id_vendor_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."vendor_sources"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vendor_sources" ADD CONSTRAINT "vendor_sources_vendor_id_vendors_id_fk" FOREIGN KEY ("vendor_id") REFERENCES "public"."vendors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "changes_source_transition_unique" ON "changes" USING btree ("source_id","before_fingerprint","after_fingerprint");--> statement-breakpoint
CREATE INDEX "source_snapshots_source_fetched_at_index" ON "source_snapshots" USING btree ("source_id","fetched_at");--> statement-breakpoint
CREATE UNIQUE INDEX "vendor_sources_vendor_name_unique" ON "vendor_sources" USING btree ("vendor_id","name");