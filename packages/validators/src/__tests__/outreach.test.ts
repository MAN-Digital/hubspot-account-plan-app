import { describe, expect, it } from "vitest";
import {
  hubspotSequenceSettingsSchema,
  outreachDraftCopySchema,
  sequenceEnrollmentRequestSchema,
} from "../outreach";

const settings = {
  subjectProperty: "hap_email_subject",
  byAngle: {
    direct: {
      sequenceId: "319467613",
      slots: [
        { channel: "email", property: "hap_touch_1" },
        { channel: "linkedin", property: "hap_touch_2" },
      ],
    },
  },
};

describe("hubspotSequenceSettingsSchema", () => {
  it("accepts one sequence per angle with ordered touches", () => {
    expect(hubspotSequenceSettingsSchema.parse(settings)).toEqual(settings);
  });

  it("refuses to point at a contact field the app does not own", () => {
    const bad = structuredClone(settings);
    bad.byAngle.direct.slots[0] = { channel: "email", property: "lifecyclestage" };
    expect(hubspotSequenceSettingsSchema.safeParse(bad).success).toBe(false);
    expect(
      hubspotSequenceSettingsSchema.safeParse({ ...settings, subjectProperty: "email" }).success,
    ).toBe(false);
  });

  it("refuses two touches that would overwrite the same field", () => {
    const repeated = structuredClone(settings);
    repeated.byAngle.direct.slots[1] = { channel: "linkedin", property: "hap_touch_1" };
    expect(hubspotSequenceSettingsSchema.safeParse(repeated).success).toBe(false);

    const onSubject = structuredClone(settings);
    onSubject.byAngle.direct.slots[0] = { channel: "email", property: "hap_email_subject" };
    expect(hubspotSequenceSettingsSchema.safeParse(onSubject).success).toBe(false);
  });

  it("refuses more than HubSpot's 10 email templates per sequence", () => {
    const slots = Array.from({ length: 11 }, (_, i) => ({
      channel: "email",
      property: `hap_touch_${i + 1}`,
    }));
    expect(
      hubspotSequenceSettingsSchema.safeParse({
        ...settings,
        byAngle: { direct: { sequenceId: "1", slots } },
      }).success,
    ).toBe(false);
  });
});

describe("outreachDraftCopySchema", () => {
  it("accepts per-person steps tied to a HubSpot contact", () => {
    const copy = {
      people: {
        "person-1": {
          contactId: "501",
          steps: [{ id: "s1", channel: "email", subject: "Hello", body: "Hi Ada" }],
        },
      },
    };
    expect(outreachDraftCopySchema.parse(copy)).toEqual(copy);
  });

  it("refuses an empty body and a contact id that is not a HubSpot id", () => {
    const person = (over: object) => ({
      people: {
        p: { contactId: "501", steps: [{ id: "s1", channel: "email", body: "Hi" }], ...over },
      },
    });
    expect(outreachDraftCopySchema.safeParse(person({ contactId: "../1" })).success).toBe(false);
    expect(
      outreachDraftCopySchema.safeParse(
        person({ steps: [{ id: "s1", channel: "email", body: "   " }] }),
      ).success,
    ).toBe(false);
  });
});

describe("sequenceEnrollmentRequestSchema", () => {
  const request = { draftId: "8e1c6f0a-3b1e-4c55-9d5e-0f6a2c1b7d10", personKey: "p" };

  it("accepts a person in a draft", () => {
    expect(sequenceEnrollmentRequestSchema.safeParse(request).success).toBe(true);
  });

  it("refuses copy, a sender or an identity from the caller", () => {
    for (const extra of [{ senderEmail: "a@b.test" }, { steps: [] }, { confirmNotSent: true }]) {
      expect(sequenceEnrollmentRequestSchema.safeParse({ ...request, ...extra }).success).toBe(
        false,
      );
    }
  });
});
