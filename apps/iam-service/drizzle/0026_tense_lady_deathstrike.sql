-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 VKU.VIC
ALTER TABLE "signing_signatures" ADD COLUMN "timestamp_status" text DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE "signing_signatures" ADD COLUMN "timestamp_gen_time" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "signing_signatures" ADD COLUMN "timestamp_tsa" text;