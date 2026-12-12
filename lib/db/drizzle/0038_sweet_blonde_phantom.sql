CREATE TABLE "product_announcement_dismissals" (
	"user_id" text NOT NULL,
	"announcement_id" text NOT NULL,
	"dismissed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "product_announcement_dismissals_pk" PRIMARY KEY("user_id","announcement_id")
);
--> statement-breakpoint
CREATE TABLE "workspace_inbox_states" (
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"notification_id" text NOT NULL,
	"read_at" timestamp with time zone,
	"dismissed_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspace_inbox_states_pk" PRIMARY KEY("workspace_id","user_id","notification_id")
);
--> statement-breakpoint
ALTER TABLE "workspace_inbox_states" ADD CONSTRAINT "workspace_inbox_states_workspace_id_vendor_watch_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."vendor_watch_workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_inbox_states" ADD CONSTRAINT "workspace_inbox_states_member_workspace_fk" FOREIGN KEY ("user_id","workspace_id") REFERENCES "public"."vendor_watch_members"("user_id","workspace_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "workspace_inbox_states_user_updated_index" ON "workspace_inbox_states" USING btree ("workspace_id","user_id","updated_at");