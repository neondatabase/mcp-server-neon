CREATE TABLE "mcpauth"."consent_approvals" (
	"browser_hash" text NOT NULL,
	"client_id" text NOT NULL,
	"redirect_uri" text NOT NULL,
	"account_id" text NOT NULL,
	"consent_mode" text NOT NULL,
	"resource_grant" jsonb NOT NULL,
	"resource_read_only_hard" boolean NOT NULL,
	"approved_grant" jsonb NOT NULL,
	"approved_scopes" jsonb NOT NULL,
	"project_choice" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "consent_approvals_browser_hash_client_id_pk" PRIMARY KEY("browser_hash","client_id")
);
--> statement-breakpoint
ALTER TABLE "mcpauth"."auth_transactions" ADD COLUMN "approved_from_account" text;--> statement-breakpoint
CREATE INDEX "consent_approvals_client_account" ON "mcpauth"."consent_approvals" USING btree ("client_id","account_id");--> statement-breakpoint
CREATE INDEX "consent_approvals_expires_at" ON "mcpauth"."consent_approvals" USING btree ("expires_at");