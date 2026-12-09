-- Databases that ran the server before it had migrations already have every
-- object here, so the baseline only records itself on them.
CREATE SCHEMA IF NOT EXISTS "mcpauth";
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "mcpauth"."api_keys" (
	"key" varchar(255) PRIMARY KEY NOT NULL,
	"value" text
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "mcpauth"."auth_transactions" (
	"id" text PRIMARY KEY NOT NULL,
	"browser_secret_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"status" text NOT NULL,
	"request" jsonb NOT NULL,
	"consent_mode" text NOT NULL,
	"ceiling" jsonb NOT NULL,
	"default_read_only" boolean NOT NULL,
	"resource_grant" jsonb NOT NULL,
	"resource_read_only_hard" boolean NOT NULL,
	"approved_grant" jsonb,
	"approved_scopes" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "auth_transactions_status_check" CHECK ("mcpauth"."auth_transactions"."status" IN ('pending', 'approved')),
	CONSTRAINT "auth_transactions_consent_mode_check" CHECK ("mcpauth"."auth_transactions"."consent_mode" IN ('confirmation', 'editable'))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "mcpauth"."authorization_codes" (
	"key" varchar(255) PRIMARY KEY NOT NULL,
	"value" text
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "mcpauth"."client_register_headers" (
	"key" varchar(255) PRIMARY KEY NOT NULL,
	"value" text
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "mcpauth"."clients" (
	"key" varchar(255) PRIMARY KEY NOT NULL,
	"value" text
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "mcpauth"."refresh_failures" (
	"key" varchar(255) PRIMARY KEY NOT NULL,
	"value" text
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "mcpauth"."refresh_locks" (
	"key" text PRIMARY KEY NOT NULL,
	"owner" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "mcpauth"."refresh_results" (
	"key" varchar(255) PRIMARY KEY NOT NULL,
	"value" text
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "mcpauth"."refresh_tokens" (
	"key" varchar(255) PRIMARY KEY NOT NULL,
	"value" text
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "mcpauth"."refresh_transient" (
	"key" text PRIMARY KEY NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "mcpauth"."tokens" (
	"key" varchar(255) PRIMARY KEY NOT NULL,
	"value" text
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "auth_transactions_expires_at" ON "mcpauth"."auth_transactions" USING btree ("expires_at");