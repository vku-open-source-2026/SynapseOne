-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 VKU.VIC
-- Opt-in protected collections: ordinary document mutations are rejected.

ALTER TABLE "synapseone_base_collections"
  ADD COLUMN IF NOT EXISTS "protected" boolean NOT NULL DEFAULT false;
