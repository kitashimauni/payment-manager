CREATE TABLE IF NOT EXISTS "payment_presets" (
	"id" text NOT NULL,
	"user_id" text NOT NULL,
	"name" varchar(80) NOT NULL,
	"items" jsonb NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"sync_version" bigint DEFAULT nextval('sync_change_version_seq') NOT NULL,
	CONSTRAINT "payment_presets_user_id_id_pk" PRIMARY KEY("user_id","id"),
	CONSTRAINT "payment_presets_name_not_blank" CHECK (length(btrim("payment_presets"."name")) > 0),
	CONSTRAINT "payment_presets_items_not_empty" CHECK (jsonb_typeof("payment_presets"."items") = 'array' AND jsonb_array_length("payment_presets"."items") > 0)
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "payment_presets" ADD CONSTRAINT "payment_presets_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "payment_presets_user_updated_at_idx" ON "payment_presets" USING btree ("user_id","updated_at","id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "payment_presets_user_sync_version_idx" ON "payment_presets" USING btree ("user_id","sync_version");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "payment_presets_user_active_idx" ON "payment_presets" USING btree ("user_id","is_active");