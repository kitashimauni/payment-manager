CREATE TYPE "public"."recurring_amount_type" AS ENUM('fixed', 'variable');--> statement-breakpoint
CREATE TYPE "public"."recurring_frequency" AS ENUM('weekly', 'monthly', 'yearly');--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "recurring_payments" (
	"id" text NOT NULL,
	"user_id" text NOT NULL,
	"name" varchar(80) NOT NULL,
	"amount" integer,
	"amount_type" "recurring_amount_type" NOT NULL,
	"payment_method_id" text NOT NULL,
	"group_id" text,
	"category_id" text,
	"start_date" date NOT NULL,
	"end_date" date,
	"frequency" "recurring_frequency" NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"sync_version" bigint DEFAULT nextval('sync_change_version_seq') NOT NULL,
	CONSTRAINT "recurring_payments_user_id_id_pk" PRIMARY KEY("user_id","id"),
	CONSTRAINT "recurring_payments_name_not_blank" CHECK (length(btrim("recurring_payments"."name")) > 0),
	CONSTRAINT "recurring_payments_amount_valid" CHECK (("recurring_payments"."amount_type" = 'fixed' AND "recurring_payments"."amount" > 0) OR ("recurring_payments"."amount_type" = 'variable' AND ("recurring_payments"."amount" IS NULL OR "recurring_payments"."amount" > 0))),
	CONSTRAINT "recurring_payments_date_range_valid" CHECK ("recurring_payments"."end_date" IS NULL OR "recurring_payments"."end_date" >= "recurring_payments"."start_date")
);
--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "recurring_payment_id" text;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "recurring_occurrence_date" date;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "recurring_payments" ADD CONSTRAINT "recurring_payments_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "recurring_payments" ADD CONSTRAINT "recurring_payments_user_payment_method_fk" FOREIGN KEY ("user_id","payment_method_id") REFERENCES "public"."payment_methods"("user_id","id") ON DELETE restrict ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "recurring_payments" ADD CONSTRAINT "recurring_payments_user_group_fk" FOREIGN KEY ("user_id","group_id") REFERENCES "public"."groups"("user_id","id") ON DELETE restrict ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "recurring_payments" ADD CONSTRAINT "recurring_payments_user_category_fk" FOREIGN KEY ("user_id","category_id") REFERENCES "public"."categories"("user_id","id") ON DELETE restrict ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "recurring_payments_user_updated_at_idx" ON "recurring_payments" USING btree ("user_id","updated_at","id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "recurring_payments_user_sync_version_idx" ON "recurring_payments" USING btree ("user_id","sync_version");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "recurring_payments_user_active_idx" ON "recurring_payments" USING btree ("user_id","is_active");--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "payments" ADD CONSTRAINT "payments_user_recurring_payment_fk" FOREIGN KEY ("user_id","recurring_payment_id") REFERENCES "public"."recurring_payments"("user_id","id") ON DELETE restrict ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "payments_user_recurring_occurrence_uq" ON "payments" USING btree ("user_id","recurring_payment_id","recurring_occurrence_date");--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_recurring_occurrence_pair" CHECK (("payments"."recurring_payment_id" IS NULL) = ("payments"."recurring_occurrence_date" IS NULL));