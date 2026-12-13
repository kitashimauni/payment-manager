ALTER TABLE "payment_presets" ADD COLUMN "status_updated_at" timestamp with time zone DEFAULT now() NOT NULL;
--> statement-breakpoint
UPDATE "payment_presets" SET "status_updated_at" = "updated_at";