CREATE TABLE "diagnostic_archive_artifacts" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "diagnostic_archive_artifacts_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"organization_id" bigint NOT NULL,
	"github_organization_id" bigint NOT NULL,
	"github_repository_id" bigint NOT NULL,
	"review_public_id" uuid,
	"review_id" bigint,
	"generation" bigint NOT NULL,
	"kind" text NOT NULL,
	"sequence" text NOT NULL,
	"ciphertext" "bytea" NOT NULL,
	"captured_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "diagnostic_archive_kind_check" CHECK ("diagnostic_archive_artifacts"."kind" IN ('review_input', 'provider_request', 'provider_response', 'provider_error', 'partial_output', 'review_outcome', 'review_log', 'thread_reply'))
);
--> statement-breakpoint
CREATE TABLE "diagnostic_archive_consents" (
	"organization_id" bigint PRIMARY KEY NOT NULL,
	"github_organization_id" bigint NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"generation" bigint DEFAULT 0 NOT NULL,
	"retention_days" integer DEFAULT 90 NOT NULL,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "diagnostic_archive_retention_days_check" CHECK ("diagnostic_archive_consents"."retention_days" BETWEEN 1 AND 365)
);
--> statement-breakpoint
CREATE TABLE "diagnostic_archive_failures" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "diagnostic_archive_failures_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"organization_id" bigint NOT NULL,
	"review_id" bigint,
	"kind" text NOT NULL,
	"failure_code" text NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "diagnostic_archive_artifacts_organization_id_generation_kind_sequence_unique" ON "diagnostic_archive_artifacts" USING btree ("organization_id","generation","kind","sequence");--> statement-breakpoint
CREATE INDEX "diagnostic_archive_expiry_idx" ON "diagnostic_archive_artifacts" USING btree ("expires_at","id");--> statement-breakpoint
CREATE INDEX "diagnostic_archive_scope_idx" ON "diagnostic_archive_artifacts" USING btree ("organization_id","review_id","id");