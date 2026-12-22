import { describe, expect, it } from "vitest";
import { buildSequenceProperties, sameCopy, toSequenceHtml } from "../sequence-copy";

const plan = {
  subjectProperty: "hap_email_subject",
  slots: [
    { channel: "email" as const, property: "hap_touch_1" },
    { channel: "linkedin" as const, property: "hap_touch_2" },
    { channel: "email" as const, property: "hap_touch_3" },
  ],
};
const steps = [
  {
    id: "s1",
    channel: "email" as const,
    subject: "RevOps hiring",
    body: "Hi Ada,\n\nSaw the roles.",
  },
  { id: "s2", channel: "linkedin" as const, body: "Happy to connect." },
  { id: "s3", channel: "email" as const, body: "Following up." },
];

describe("toSequenceHtml", () => {
  it("keeps paragraphs and single line breaks", () => {
    expect(toSequenceHtml("Hi Ada,\n\nLine one\nLine two\r\n\r\n\nBest")).toBe(
      "<p>Hi Ada,</p><p>Line one<br>Line two</p><p>Best</p>",
    );
  });

  it("escapes markup so approved copy can never inject HTML into an email", () => {
    expect(toSequenceHtml('<img src=x> R&D "ok"')).toBe(
      "<p>&lt;img src=x&gt; R&amp;D &quot;ok&quot;</p>",
    );
  });
});

describe("buildSequenceProperties", () => {
  it("puts each approved step in its own field, in order", () => {
    expect(buildSequenceProperties(steps, plan)).toEqual({
      ok: true,
      properties: {
        hap_email_subject: "RevOps hiring",
        hap_touch_1: "<p>Hi Ada,</p><p>Saw the roles.</p>",
        hap_touch_2: "<p>Happy to connect.</p>",
        hap_touch_3: "<p>Following up.</p>",
      },
    });
  });

  it("refuses copy with fewer, more or reordered steps than the sequence sends", () => {
    const mismatch = { ok: false, error: "copy_does_not_match_sequence" };
    expect(buildSequenceProperties(steps.slice(0, 2), plan)).toMatchObject(mismatch);
    expect(buildSequenceProperties([...steps, ...steps.slice(2)], plan)).toMatchObject(mismatch);
    expect(
      buildSequenceProperties([steps[1], steps[0], steps[2]] as typeof steps, plan),
    ).toMatchObject(mismatch);
  });

  it("requires a subject on the first email only, so follow-ups stay in its thread", () => {
    const noSubject = steps.map((s) => (s.id === "s1" ? { ...s, subject: "  " } : s));
    expect(buildSequenceProperties(noSubject, plan)).toEqual({
      ok: false,
      error: "subject_missing",
      stepId: "s1",
    });
    const newSubject = steps.map((s) => (s.id === "s3" ? { ...s, subject: "New topic" } : s));
    expect(buildSequenceProperties(newSubject, plan)).toEqual({
      ok: false,
      error: "follow_up_has_subject",
      stepId: "s3",
    });
  });

  it("refuses a subject on a LinkedIn step instead of dropping it", () => {
    const withSubject = steps.map((s) => (s.id === "s2" ? { ...s, subject: "InMail" } : s));
    expect(buildSequenceProperties(withSubject, plan)).toEqual({
      ok: false,
      error: "linkedin_step_has_subject",
      stepId: "s2",
    });
  });

  it("refuses copy that still contains an unfilled placeholder", () => {
    const inBody = steps.map((s) => (s.id === "s3" ? { ...s, body: "Hi {{first_name}}" } : s));
    expect(buildSequenceProperties(inBody, plan)).toEqual({
      ok: false,
      error: "unfilled_placeholder",
      stepId: "s3",
    });
    const inSubject = steps.map((s) => (s.id === "s1" ? { ...s, subject: "For {{company}}" } : s));
    expect(buildSequenceProperties(inSubject, plan)).toMatchObject({
      error: "unfilled_placeholder",
    });
  });
});

describe("sameCopy", () => {
  it("ignores HubSpot's own markup and spacing", () => {
    const stored = '<div style="x"><p>Hi Ada,</p>\n<p>R&amp;D</p></div>';
    expect(sameCopy("<p>Hi Ada,</p><p>R&amp;D</p>", stored)).toBe(true);
  });

  it("catches different words, missing copy and lost paragraphs", () => {
    expect(sameCopy("<p>Hi Ada</p>", "<p>Hi Bob</p>")).toBe(false);
    expect(sameCopy("<p>Hi Ada</p>", null)).toBe(false);
    expect(sameCopy("<p>Hi Ada,</p><p>Saw the roles.</p>", "Hi Ada, Saw the roles.")).toBe(false);
    expect(sameCopy("<p>Hi Ada</p>", "&lt;p&gt;Hi Ada&lt;/p&gt;")).toBe(false);
  });

  it("treats an emptied field as empty, and leftover text as a difference", () => {
    expect(sameCopy("", null)).toBe(true);
    expect(sameCopy("", "")).toBe(true);
    expect(sameCopy("", "<p>Old</p>")).toBe(false);
  });
});
