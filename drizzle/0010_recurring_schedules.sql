ALTER TYPE "public"."recurring_frequency" ADD VALUE 'daily';--> statement-breakpoint
ALTER TABLE "recurring_payments" ADD COLUMN "schedule" jsonb;--> statement-breakpoint
ALTER TABLE "recurring_payments" ADD CONSTRAINT "recurring_payments_schedule_interval_valid" CHECK ("recurring_payments"."schedule" IS NULL OR (
      jsonb_typeof("recurring_payments"."schedule") = 'object'
      AND "recurring_payments"."schedule" ? 'interval'
      AND jsonb_typeof("recurring_payments"."schedule"->'interval') = 'number'
      AND "recurring_payments"."schedule"->>'interval' ~ '^[1-9][0-9]{0,3}$'
    ));