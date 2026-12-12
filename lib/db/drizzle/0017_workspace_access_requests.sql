CREATE TABLE "vendor_watch_workspace_access_requests" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"email" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"invitation_id" text,
	"invited_at" timestamp with time zone,
	"invited_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "vendor_watch_workspace_access_requests" ADD CONSTRAINT "vendor_watch_workspace_access_requests_workspace_id_vendor_watch_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."vendor_watch_workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vendor_watch_workspace_access_requests" ADD CONSTRAINT "vendor_watch_workspace_access_requests_invitation_id_vendor_watch_invitations_id_fk" FOREIGN KEY ("invitation_id") REFERENCES "public"."vendor_watch_invitations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "vendor_watch_workspace_access_requests_workspace_status_created_at_index" ON "vendor_watch_workspace_access_requests" USING btree ("workspace_id","status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "vendor_watch_workspace_access_requests_pending_workspace_user_unique" ON "vendor_watch_workspace_access_requests" USING btree ("workspace_id","user_id") WHERE "vendor_watch_workspace_access_requests"."status" = 'pending';