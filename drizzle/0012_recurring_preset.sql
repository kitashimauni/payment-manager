ALTER TABLE "recurring_payments" ADD COLUMN "preset_id" text;--> statement-breakpoint
ALTER TABLE "recurring_occurrence_skips" ADD COLUMN "recorded_payment_ids" jsonb;--> statement-breakpoint
DROP INDEX "payments_user_recurring_occurrence_uq";--> statement-breakpoint
CREATE UNIQUE INDEX "payments_user_recurring_occurrence_uq" ON "payments" USING btree ("user_id", "recurring_payment_id", "recurring_occurrence_date") WHERE "payments"."preset_item_order" IS NULL;--> statement-breakpoint
ALTER TABLE "recurring_payments" ADD CONSTRAINT "recurring_preset_confirm_only" CHECK ("recurring_payments"."preset_id" IS NULL OR "recurring_payments"."recording_mode" = 'confirm');--> statement-breakpoint
ALTER TABLE "recurring_occurrence_skips" ADD CONSTRAINT "recurring_recorded_payment_ids_valid" CHECK ("recurring_occurrence_skips"."recorded_payment_ids" IS NULL OR (jsonb_typeof("recurring_occurrence_skips"."recorded_payment_ids") = 'array' AND jsonb_array_length("recurring_occurrence_skips"."recorded_payment_ids") BETWEEN 1 AND 30 AND "recurring_occurrence_skips"."is_skipped" = true));
