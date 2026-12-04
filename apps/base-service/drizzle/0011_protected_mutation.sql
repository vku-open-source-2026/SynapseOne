-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 VKU.VIC
-- Durable protected-mutation audit journal and idempotency ledger.
-- The audit row and the operation outcome are committed in the same
-- transaction as the document mutation.

CREATE TABLE IF NOT EXISTS "synapseone_base_protected_audit" (
  "audit_id" text PRIMARY KEY NOT NULL,
  "org_id" text,
  "account_id" text,
  "collection_id" text NOT NULL,
  "document_id" text NOT NULL,
  "operation_id" text NOT NULL,
  "request_fingerprint" text NOT NULL,
  "previous_version" integer NOT NULL,
  "record_version" integer NOT NULL,
  "occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
  "envelope" jsonb NOT NULL,
  "before_state" jsonb,
  "after_state" jsonb,
  CONSTRAINT "uq_base_protected_audit_operation" UNIQUE ("collection_id","operation_id")
);

CREATE INDEX IF NOT EXISTS "idx_base_protected_audit_document"
  ON "synapseone_base_protected_audit" USING btree ("collection_id","document_id","occurred_at");

CREATE TABLE IF NOT EXISTS "synapseone_base_protected_operations" (
  "collection_id" text NOT NULL,
  "operation_id" text NOT NULL,
  "request_fingerprint" text NOT NULL,
  "document_id" text NOT NULL,
  "audit_id" text NOT NULL,
  "outcome" jsonb NOT NULL,
  "committed_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "synapseone_base_protected_operations_pk" PRIMARY KEY ("collection_id","operation_id")
);

CREATE INDEX IF NOT EXISTS "idx_base_protected_operations_document"
  ON "synapseone_base_protected_operations" USING btree ("collection_id","document_id");
