-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 VKU.VIC
ALTER TABLE "refresh_tokens" ADD COLUMN IF NOT EXISTS "consumed_at" timestamp with time zone;
