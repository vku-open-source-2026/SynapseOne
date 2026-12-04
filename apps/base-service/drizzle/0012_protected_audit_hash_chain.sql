-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 VKU.VIC
-- Tamper-evident hash chain over the authoritative protected audit journal.

ALTER TABLE "synapseone_base_protected_audit"
  ADD COLUMN IF NOT EXISTS "previous_hash" text,
  ADD COLUMN IF NOT EXISTS "entry_hash" text;

CREATE INDEX IF NOT EXISTS "idx_base_protected_audit_chain"
  ON "synapseone_base_protected_audit" USING btree ("collection_id","occurred_at","audit_id");
