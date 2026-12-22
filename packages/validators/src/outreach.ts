import { z } from "zod";

/** HubSpot allows at most 10 email templates in one sequence. */
const MAX_SEQUENCE_EMAILS = 10;

const hubspotIdSchema = z.string().regex(/^\d{1,32}$/);

/**
 * Contact fields this app may write. The `hap_` prefix is the guard that a
 * configuration mistake can never overwrite a customer's own contact data.
 */
export const ownedContactPropertySchema = z.string().regex(/^hap_[a-z0-9_]{1,90}$/);

export const outreachChannelSchema = z.enum(["email", "linkedin"]);

export const outreachStepSchema = z.object({
  id: z.string().min(1).max(128),
  channel: outreachChannelSchema,
  subject: z.string().max(500).optional(),
  body: z
    .string()
    .max(20_000)
    .refine((body) => body.trim().length > 0, "body is empty"),
});

/** Shape of `outreach_drafts.copy`: the reviewed copy, per person. */
export const outreachDraftCopySchema = z.object({
  people: z.record(
    z.string().min(1).max(128),
    z.object({
      contactId: hubspotIdSchema,
      steps: z.array(outreachStepSchema).min(1).max(30),
    }),
  ),
});

const angleSequenceSchema = z.object({
  sequenceId: hubspotIdSchema,
  /** The sequence's touches in sending order, and the contact field each one reads. */
  slots: z
    .array(z.object({ channel: outreachChannelSchema, property: ownedContactPropertySchema }))
    .min(1)
    .max(30)
    .refine(
      (slots) => slots.filter((slot) => slot.channel === "email").length <= MAX_SEQUENCE_EMAILS,
      `a HubSpot sequence holds at most ${MAX_SEQUENCE_EMAILS} emails`,
    ),
});

/**
 * Shape of `outreach_config.settings.hubspotSequences`: one HubSpot sequence per
 * campaign angle. The sequence is reused for everyone; the personal copy lives
 * in contact fields that the sequence's templates read.
 */
export const hubspotSequenceSettingsSchema = z
  .object({
    subjectProperty: ownedContactPropertySchema,
    byAngle: z.record(z.string().min(1).max(128), angleSequenceSchema),
  })
  .refine(
    ({ subjectProperty, byAngle }) =>
      Object.values(byAngle).every(({ slots }) => {
        const properties = [subjectProperty, ...slots.map((slot) => slot.property)];
        return new Set(properties).size === properties.length;
      }),
    "every touch needs its own contact field",
  );

export const companyIdParamSchema = z.string().regex(/^[A-Za-z0-9._-]{1,128}$/);

/**
 * Body of `POST /api/outreach/:companyId/sequence-enrollments`. Strict on
 * purpose: copy and sender come from the approved draft, never from the caller.
 */
export const sequenceEnrollmentRequestSchema = z
  .object({ draftId: z.string().uuid(), personKey: z.string().min(1).max(128) })
  .strict();

export type OutreachStep = z.infer<typeof outreachStepSchema>;
export type HubspotSequenceSettings = z.infer<typeof hubspotSequenceSettingsSchema>;
export type AngleSequence = z.infer<typeof angleSequenceSchema>;
