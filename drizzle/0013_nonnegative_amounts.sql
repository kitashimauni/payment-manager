-- Widen the existing amount columns so every JS safe integer round-trips
-- through PostgreSQL. ALTER TYPE may rewrite tables and acquires an exclusive
-- lock; run the normal backup/migrate sequence before the app and scheduler.
ALTER TABLE "payments" DROP CONSTRAINT "payments_amount_positive";--> statement-breakpoint
ALTER TABLE "recurring_payments" DROP CONSTRAINT "recurring_payments_amount_valid";--> statement-breakpoint
ALTER TABLE "payments" ALTER COLUMN "amount" SET DATA TYPE bigint;--> statement-breakpoint
ALTER TABLE "recurring_payments" ALTER COLUMN "amount" SET DATA TYPE bigint;--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_amount_valid" CHECK ("payments"."amount" BETWEEN 0 AND 9007199254740991);--> statement-breakpoint
ALTER TABLE "recurring_payments" ADD CONSTRAINT "recurring_payments_amount_valid" CHECK (("recurring_payments"."amount_type" = 'fixed' AND "recurring_payments"."amount" IS NOT NULL AND "recurring_payments"."amount" BETWEEN 0 AND 9007199254740991) OR ("recurring_payments"."amount_type" = 'variable' AND ("recurring_payments"."amount" IS NULL OR "recurring_payments"."amount" BETWEEN 0 AND 9007199254740991)));
