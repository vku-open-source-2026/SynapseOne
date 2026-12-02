-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 VKU.VIC
ALTER TABLE "synapseone_executions" ADD COLUMN "pause_task_id" text;--> statement-breakpoint
ALTER TABLE "synapseone_executions" ADD COLUMN "pause_node" text;