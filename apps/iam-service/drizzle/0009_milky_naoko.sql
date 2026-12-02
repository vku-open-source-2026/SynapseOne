-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 VKU.VIC
ALTER TABLE "users" ADD COLUMN "auth_version" integer DEFAULT 0 NOT NULL;