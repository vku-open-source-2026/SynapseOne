-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 VKU.VIC
ALTER TABLE "synapseone_executions" ADD COLUMN IF NOT EXISTS "runner_instance_id" text;
