ALTER TABLE "groups" ADD COLUMN "status_updated_at" timestamp with time zone DEFAULT now() NOT NULL;
--> statement-breakpoint
UPDATE "groups" SET "status_updated_at" = "updated_at";