-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 VKU.VIC
CREATE TABLE "signing_keys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"name" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"algorithm" text NOT NULL,
	"public_key_pem" text NOT NULL,
	"encrypted_private_key" text NOT NULL,
	"fingerprint" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"rotated_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"revoked_by" text,
	"revoke_reason" text
);
--> statement-breakpoint
CREATE TABLE "signing_signatures" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"key_id" uuid NOT NULL,
	"payload_type" text NOT NULL,
	"payload_hash" text NOT NULL,
	"purpose" text,
	"envelope" jsonb NOT NULL,
	"signed_at" timestamp with time zone NOT NULL,
	"signer_user_id" text,
	"signer_account_id" text,
	"signer_kind" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "signing_keys" ADD CONSTRAINT "signing_keys_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "signing_signatures" ADD CONSTRAINT "signing_signatures_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "signing_signatures" ADD CONSTRAINT "signing_signatures_key_id_signing_keys_id_fk" FOREIGN KEY ("key_id") REFERENCES "public"."signing_keys"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "signing_keys_org_name_version_key" ON "signing_keys" USING btree ("org_id","name","version");--> statement-breakpoint
CREATE UNIQUE INDEX "signing_keys_org_name_active_key" ON "signing_keys" USING btree ("org_id","name") WHERE "signing_keys"."status" = 'active';--> statement-breakpoint
CREATE INDEX "idx_signing_keys_org" ON "signing_keys" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "idx_signing_keys_org_name" ON "signing_keys" USING btree ("org_id","name","status");--> statement-breakpoint
CREATE INDEX "idx_signing_signatures_org" ON "signing_signatures" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "idx_signing_signatures_key" ON "signing_signatures" USING btree ("key_id");--> statement-breakpoint
CREATE INDEX "idx_signing_signatures_hash" ON "signing_signatures" USING btree ("org_id","payload_hash");