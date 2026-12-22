-- 0015 — HubSpot sequences are the only outreach channel.
--
-- Adds one record per contact and campaign angle, written before HubSpot is
-- called, and removes the two campaign tables 0013 made for the earlier
-- provider. They were never filled by a release; the guard stops the migration
-- instead of deleting rows if that turns out to be wrong.

CREATE TABLE IF NOT EXISTS "outreach_sequence_enrollments" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "tenant_id" uuid NOT NULL REFERENCES "public"."tenants"("id") ON DELETE cascade,
  "company_id" text NOT NULL,
  "contact_id" text NOT NULL,
  "angle_key" text NOT NULL,
  "person_key" text NOT NULL,
  "draft_id" uuid REFERENCES "public"."outreach_drafts"("id") ON DELETE set null,
  "sequence_id" text NOT NULL,
  "sender_email" text NOT NULL,
  "hubspot_user_id" text NOT NULL,
  "fields" jsonb NOT NULL,
  "status" text NOT NULL,
  "attempt_id" uuid NOT NULL,
  "attempted_at" timestamp with time zone DEFAULT now() NOT NULL,
  "hubspot_enrollment_id" text,
  "failure_reason" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "outreach_sequence_enrollments_contact_angle_unique" UNIQUE("tenant_id","contact_id","angle_key"),
  CONSTRAINT "outreach_sequence_enrollments_status_check" CHECK (status in ('preparing', 'sending', 'enrolled', 'failed', 'unknown', 'unresolved'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "outreach_sequence_enrollments_one_open_attempt" ON "outreach_sequence_enrollments" USING btree ("tenant_id","contact_id") WHERE status in ('preparing', 'sending');
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "outreach_sequence_enrollments_tenant_company_idx" ON "outreach_sequence_enrollments" USING btree ("tenant_id","company_id");
--> statement-breakpoint
ALTER TABLE "outreach_sequence_enrollments" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "outreach_sequence_enrollments" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "outreach_sequence_enrollments_tenant_select" ON "outreach_sequence_enrollments";
DROP POLICY IF EXISTS "outreach_sequence_enrollments_tenant_insert" ON "outreach_sequence_enrollments";
CREATE POLICY "outreach_sequence_enrollments_tenant_select" ON "outreach_sequence_enrollments" FOR ALL USING ("tenant_id" = current_setting('app.tenant_id', true)::uuid);
CREATE POLICY "outreach_sequence_enrollments_tenant_insert" ON "outreach_sequence_enrollments" FOR INSERT WITH CHECK ("tenant_id" = current_setting('app.tenant_id', true)::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON "outreach_sequence_enrollments" TO hap_app;
--> statement-breakpoint
-- Fail instead of counting zero when the migrating role is subject to RLS.
SET LOCAL row_security = off;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM "outreach_campaigns") OR EXISTS (SELECT 1 FROM "outreach_campaign_members") THEN
    RAISE EXCEPTION 'outreach_campaigns still holds rows; export them before running 0015';
  END IF;
END $$;
SET LOCAL row_security = on;
--> statement-breakpoint
DROP TABLE "outreach_campaign_members";
--> statement-breakpoint
DROP TABLE "outreach_campaigns";
