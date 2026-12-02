-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 VKU.VIC
ALTER TABLE "org_quotas" ADD COLUMN "unlimited" boolean DEFAULT false NOT NULL;--> statement-breakpoint
INSERT INTO "org_quotas" ("org_id", "service", "unlimited", "created_at", "updated_at")
SELECT "id", 'inference', true, now(), now()
FROM "organizations"
WHERE "slug" = 'acme'
ON CONFLICT ("org_id", "service") DO UPDATE SET "unlimited" = true, "updated_at" = now();
