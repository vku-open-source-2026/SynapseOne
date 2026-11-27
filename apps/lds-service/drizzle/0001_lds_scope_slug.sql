-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 VKU.VIC
-- Audit F17: datasource slugs are unique per org for org-bound rows, per
-- account for account-only rows, and globally for rows with neither. The old
-- `(coalesce(org_id,''), slug)` index put every account-only tenant into the
-- same '' namespace.
--
-- Resolve any duplicates that could only exist after a partially applied or
-- manual index change, then replace the old index atomically. The previous
-- index normally makes duplicates impossible, so this is a safety net.
DO $$
DECLARE
  duplicate RECORD;
BEGIN
  FOR duplicate IN
    SELECT id
    FROM (
      SELECT
        id,
        row_number() OVER (
          PARTITION BY
            CASE
              WHEN org_id IS NOT NULL THEN 'org:' || org_id
              WHEN account_id IS NOT NULL THEN 'account:' || account_id
              ELSE 'global'
            END,
            slug
          ORDER BY created_at ASC, id ASC
        ) AS rn
      FROM "lds_datasources"
    ) ranked
    WHERE ranked.rn > 1
  LOOP
    UPDATE "lds_datasources"
    SET "slug" = "slug" || '-dup-' || substr(replace("id", '-', ''), 1, 8)
    WHERE "id" = duplicate.id;
  END LOOP;
END $$;
--> statement-breakpoint
DROP INDEX IF EXISTS "idx_lds_datasources_scope_slug";
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "idx_lds_datasources_org_slug"
  ON "lds_datasources" USING btree ("org_id", "slug")
  WHERE "lds_datasources"."org_id" is not null;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "idx_lds_datasources_account_slug"
  ON "lds_datasources" USING btree ("account_id", "slug")
  WHERE "lds_datasources"."org_id" is null and "lds_datasources"."account_id" is not null;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "idx_lds_datasources_global_slug"
  ON "lds_datasources" USING btree ("slug")
  WHERE "lds_datasources"."org_id" is null and "lds_datasources"."account_id" is null;
