CREATE TABLE "analysis_rate_limits" (
"user_id" text NOT NULL,
"change_id" integer NOT NULL,
"window_started_at" timestamp with time zone NOT NULL,
"attempt_count" integer DEFAULT 0 NOT NULL,
"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
CONSTRAINT "analysis_rate_limits_user_id_change_id_pk" PRIMARY KEY("user_id","change_id")
);