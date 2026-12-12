CREATE TABLE "vendor_watch_pending_paddle_checkouts" (
	"workspace_id" text NOT NULL,
	"environment" text NOT NULL,
	"plan" text NOT NULL,
	"cadence" text NOT NULL,
	"price_id" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"paddle_transaction_id" text,
	"checkout_url" text,
	"expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "vendor_watch_pending_paddle_checkouts_idempotency_key_unique" UNIQUE("idempotency_key")
);
--> statement-breakpoint
ALTER TABLE "vendor_watch_pending_paddle_checkouts" ADD CONSTRAINT "vendor_watch_pending_paddle_checkouts_workspace_id_vendor_watch_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."vendor_watch_workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "vendor_watch_pending_paddle_checkouts_workspace_environment_unique" ON "vendor_watch_pending_paddle_checkouts" USING btree ("workspace_id","environment");