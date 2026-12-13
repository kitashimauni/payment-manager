CREATE TYPE "public"."recurring_recording_mode" AS ENUM('automatic', 'confirm');--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "recurring_occurrence_skips" (
	"id" text NOT NULL,
	"user_id" text NOT NULL,
	"recurring_payment_id" text NOT NULL,
	"occurrence_date" date NOT NULL,
	"is_skipped" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"sync_version" bigint DEFAULT nextval('sync_change_version_seq') NOT NULL,
	CONSTRAINT "recurring_occurrence_skips_user_id_id_pk" PRIMARY KEY("user_id","id")
);
--> statement-breakpoint
ALTER TABLE "recurring_payments" ADD COLUMN "recording_mode" "recurring_recording_mode" DEFAULT 'automatic' NOT NULL;--> statement-breakpoint
UPDATE "recurring_payments" SET "recording_mode" = 'confirm' WHERE "amount_type" = 'variable';--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "recurring_occurrence_skips" ADD CONSTRAINT "recurring_occurrence_skips_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "recurring_occurrence_skips" ADD CONSTRAINT "recurring_occurrence_skips_user_rule_fk" FOREIGN KEY ("user_id","recurring_payment_id") REFERENCES "public"."recurring_payments"("user_id","id") ON DELETE restrict ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "recurring_occurrence_skips_occurrence_uq" ON "recurring_occurrence_skips" USING btree ("user_id","recurring_payment_id","occurrence_date");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "recurring_occurrence_skips_user_updated_at_idx" ON "recurring_occurrence_skips" USING btree ("user_id","updated_at","id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "recurring_occurrence_skips_user_sync_version_idx" ON "recurring_occurrence_skips" USING btree ("user_id","sync_version");--> statement-breakpoint
ALTER TABLE "recurring_payments" ADD CONSTRAINT "recurring_payments_recording_mode_valid" CHECK ("recurring_payments"."amount_type" = 'fixed' OR "recurring_payments"."recording_mode" = 'confirm');