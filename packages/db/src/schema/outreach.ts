import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { snapshots } from "./snapshots.js";
import { tenants } from "./tenants.js";

export const outreachDrafts = pgTable(
  "outreach_drafts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    companyId: text("company_id").notNull(),
    snapshotId: uuid("snapshot_id").references(() => snapshots.id, { onDelete: "set null" }),
    angleKey: text("angle_key"),
    includedPeople: jsonb("included_people").notNull().default(sql`'[]'::jsonb`),
    envelope: jsonb("envelope").notNull().default(sql`'{}'::jsonb`),
    cadence: jsonb("cadence").notNull().default(sql`'{}'::jsonb`),
    copy: jsonb("copy").notNull().default(sql`'{}'::jsonb`),
    qa: jsonb("qa").notNull().default(sql`'{}'::jsonb`),
    status: text("status").notNull().default("draft"),
    approvedBy: text("approved_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("outreach_drafts_tenant_company_idx").on(table.tenantId, table.companyId),
    index("outreach_drafts_tenant_status_idx").on(table.tenantId, table.status),
  ],
);

/**
 * Every attempt to put a contact into a HubSpot sequence. The row is saved
 * before HubSpot is called, so a lost answer can never look like "not sent".
 *
 * preparing → sending → enrolled | failed (nothing was sent) | unknown
 * unknown → enrolled | failed | unresolved, once HubSpot shows what happened
 */
export const outreachSequenceEnrollments = pgTable(
  "outreach_sequence_enrollments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    companyId: text("company_id").notNull(),
    contactId: text("contact_id").notNull(),
    angleKey: text("angle_key").notNull(),
    personKey: text("person_key").notNull(),
    draftId: uuid("draft_id").references(() => outreachDrafts.id, { onDelete: "set null" }),
    sequenceId: text("sequence_id").notNull(),
    senderEmail: text("sender_email").notNull(),
    hubspotUserId: text("hubspot_user_id").notNull(),
    /** The exact contact fields, and so the exact copy, of this attempt. */
    fields: jsonb("fields").$type<Record<string, string>>().notNull(),
    status: text("status").notNull(),
    /** Changes with every attempt; only the current attempt may update the row. */
    attemptId: uuid("attempt_id").notNull(),
    attemptedAt: timestamp("attempted_at", { withTimezone: true }).notNull().defaultNow(),
    hubspotEnrollmentId: text("hubspot_enrollment_id"),
    failureReason: text("failure_reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("outreach_sequence_enrollments_contact_angle_unique").on(
      table.tenantId,
      table.contactId,
      table.angleKey,
    ),
    uniqueIndex("outreach_sequence_enrollments_one_open_attempt")
      .on(table.tenantId, table.contactId)
      .where(sql`status in ('preparing', 'sending')`),
    index("outreach_sequence_enrollments_tenant_company_idx").on(table.tenantId, table.companyId),
    check(
      "outreach_sequence_enrollments_status_check",
      sql`status in ('preparing', 'sending', 'enrolled', 'failed', 'unknown', 'unresolved')`,
    ),
  ],
);

export const outreachConfig = pgTable(
  "outreach_config",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    positioning: jsonb("positioning").notNull().default(sql`'{}'::jsonb`),
    vocabulary: jsonb("vocabulary").notNull().default(sql`'{}'::jsonb`),
    frameworks: jsonb("frameworks").notNull().default(sql`'{}'::jsonb`),
    exportProvider: text("export_provider"),
    settings: jsonb("settings").notNull().default(sql`'{}'::jsonb`),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [unique("outreach_config_tenant_unique").on(table.tenantId)],
);

export const outreachAngles = pgTable(
  "outreach_angles",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    angleKey: text("angle_key").notNull(),
    name: text("name").notNull(),
    goal: text("goal").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    targetPersonas: jsonb("target_personas").notNull().default(sql`'[]'::jsonb`),
    channels: jsonb("channels").notNull().default(sql`'[]'::jsonb`),
    frameworks: jsonb("frameworks").notNull().default(sql`'[]'::jsonb`),
    tone: text("tone"),
    guardrails: jsonb("guardrails").notNull().default(sql`'{}'::jsonb`),
    disallowedClaims: jsonb("disallowed_claims").notNull().default(sql`'[]'::jsonb`),
    qaRules: jsonb("qa_rules").notNull().default(sql`'[]'::jsonb`),
    cadenceTemplate: jsonb("cadence_template").notNull().default(sql`'{}'::jsonb`),
    enabledForReps: boolean("enabled_for_reps").notNull().default(true),
    createdByHubspotUserId: text("created_by_hubspot_user_id"),
    updatedByHubspotUserId: text("updated_by_hubspot_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("outreach_angles_tenant_key_unique").on(table.tenantId, table.angleKey),
    index("outreach_angles_tenant_enabled_idx").on(table.tenantId, table.enabled),
  ],
);
