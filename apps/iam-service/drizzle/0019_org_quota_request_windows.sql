-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 VKU.VIC
ALTER TABLE "org_quotas" ADD COLUMN "requests_per_5h" integer;--> statement-breakpoint
ALTER TABLE "org_quotas" ADD COLUMN "requests_per_day" integer;