-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 VKU.VIC
ALTER TABLE "synapseone_executions" ADD COLUMN IF NOT EXISTS "resource_requirements" jsonb DEFAULT '{}'::jsonb NOT NULL;
--> statement-breakpoint
ALTER TABLE "synapseone_inference_jobs" ADD COLUMN IF NOT EXISTS "resource_requirements" jsonb DEFAULT '{}'::jsonb NOT NULL;
