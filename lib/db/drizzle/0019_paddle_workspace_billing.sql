CREATE TABLE "vendor_watch_paddle_events" (
	"event_id" text PRIMARY KEY NOT NULL,
	"event_type" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"disposition" text NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "vendor_watch_subscriptions" (
	"workspace_id" text PRIMARY KEY NOT NULL,
	"plan" text NOT NULL,
	"status" text NOT NULL,
	"paddle_customer_id" text,
	"paddle_subscription_id" text,
	"paddle_price_id" text,
	"current_period_starts_at" timestamp with time zone,
	"current_period_ends_at" timestamp with time zone,
	"cancel_at_period_end" boolean DEFAULT false NOT NULL,
	"last_event_occurred_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "vendor_watch_workspaces" ADD COLUMN "billing_owner_workspace_id" text;--> statement-breakpoint
ALTER TABLE "slack_notification_deliveries" ADD COLUMN "channel_name" text;--> statement-breakpoint
ALTER TABLE "vendor_watch_subscriptions" ADD CONSTRAINT "vendor_watch_subscriptions_workspace_id_vendor_watch_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."vendor_watch_workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "vendor_watch_subscriptions_paddle_subscription_unique" ON "vendor_watch_subscriptions" USING btree ("paddle_subscription_id") WHERE "vendor_watch_subscriptions"."paddle_subscription_id" is not null;--> statement-breakpoint
ALTER TABLE "vendor_watch_workspaces" ADD CONSTRAINT "vendor_watch_workspaces_billing_owner_workspace_id_vendor_watch_workspaces_id_fk" FOREIGN KEY ("billing_owner_workspace_id") REFERENCES "public"."vendor_watch_workspaces"("id") ON DELETE set null ON UPDATE no action;