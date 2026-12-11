ALTER TABLE "organizations" ADD COLUMN "data_residency" text DEFAULT 'eu' NOT NULL;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "data_residency_confirmed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "organizations" ADD CONSTRAINT "organizations_data_residency_check" CHECK ("organizations"."data_residency" IN ('eu', 'us'));