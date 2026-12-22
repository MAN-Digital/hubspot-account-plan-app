import { describe, expect, it, vi } from "vitest";
import { HubSpotApiError } from "../../apps/api/src/lib/hubspot-sequences";
import {
  createMissingFields,
  enrollSample,
  fieldDefinitions,
  fieldProblems,
  parseCheckArgs,
} from "../hubspot-sequence-check";

const plan = {
  subjectProperty: "hap_email_subject",
  slots: [
    { channel: "email" as const, property: "hap_touch_1" },
    { channel: "linkedin" as const, property: "hap_touch_2" },
    { channel: "email" as const, property: "hap_touch_3" },
  ],
};
describe("fieldDefinitions", () => {
  it("keeps the subject as plain text and each touch as rich text", () => {
    expect(fieldDefinitions(plan).map((f) => [f.name, f.type, f.fieldType])).toEqual([
      ["hap_email_subject", "string", "text"],
      ["hap_touch_1", "string", "html"],
      ["hap_touch_2", "string", "html"],
      ["hap_touch_3", "string", "html"],
    ]);
  });
});

describe("createMissingFields", () => {
  it("creates only what is missing and never changes an existing field", async () => {
    const calls: Array<[string, string]> = [];
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      const path = url.replace("https://api.hubapi.com", "");
      calls.push([init.method ?? "GET", path]);
      const exists = path.endsWith("/groups/hap_outreach") || path.endsWith("/hap_touch_1");
      if (init.method === "GET") return new Response("{}", { status: exists ? 200 : 404 });
      return new Response("{}", { status: 201 });
    });
    const created = await createMissingFields(fetchImpl, plan);
    expect(created).toEqual(["hap_email_subject", "hap_touch_2", "hap_touch_3"]);
    expect(calls.filter(([method]) => method === "POST")).toHaveLength(3);
    expect(calls.some(([method]) => method === "PATCH" || method === "DELETE")).toBe(false);
  });

  it("stops on an unexpected answer instead of guessing that a field is missing", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 500 }));
    await expect(createMissingFields(fetchImpl, plan)).rejects.toThrow("500");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe("parseCheckArgs", () => {
  it("only reads unless told otherwise", () => {
    expect(parseCheckArgs(["--sequence", "42", "--user", "77"])).toMatchObject({
      mode: "check",
      sequenceId: "42",
      userId: "77",
    });
  });

  it("needs a contact and a sender before it will enroll anyone", () => {
    const base = ["--enroll", "--sequence", "42", "--user", "77"];
    expect(() => parseCheckArgs(base)).toThrow("--contact");
    expect(() => parseCheckArgs([...base, "--contact", "501"])).toThrow("--sender");
    expect(
      parseCheckArgs([...base, "--contact", "501", "--sender", "a@example.test"]),
    ).toMatchObject({ mode: "enroll", contactId: "501", senderEmail: "a@example.test" });
  });

  it("uses the field names the app is set up with", () => {
    const base = ["--sequence", "42", "--user", "77", "--touches", "email,linkedin"];
    expect(parseCheckArgs(base).plan).toEqual({
      subjectProperty: "hap_email_subject",
      slots: [
        { channel: "email", property: "hap_touch_1" },
        { channel: "linkedin", property: "hap_touch_2" },
      ],
    });
    const custom = [...base, "--subject-field", "hap_subj", "--touch-fields", "hap_a,hap_b"];
    expect(parseCheckArgs(custom).plan).toEqual({
      subjectProperty: "hap_subj",
      slots: [
        { channel: "email", property: "hap_a" },
        { channel: "linkedin", property: "hap_b" },
      ],
    });
    expect(() => parseCheckArgs([...base, "--touch-fields", "hap_a"])).toThrow("2 touches");
    expect(() => parseCheckArgs([...base, "--subject-field", "email"])).toThrow("hap_");
    expect(() => parseCheckArgs([...base, "--touch-fields", "hap_a,hap_a"])).toThrow("its own");
  });

  it("refuses two write modes at once and unknown options", () => {
    expect(() => parseCheckArgs(["--enroll", "--create-fields"])).toThrow("one of");
    expect(() => parseCheckArgs(["--sned"])).toThrow("--sned");
  });
});

describe("fieldProblems", () => {
  const reading = (types: Record<string, string>) => async (url: string) => {
    const fieldType = types[url.split("/").at(-1) ?? ""];
    return fieldType
      ? new Response(JSON.stringify({ fieldType }))
      : new Response("{}", { status: 404 });
  };

  it("accepts a text subject and rich-text touches", async () => {
    const types = {
      hap_email_subject: "text",
      hap_touch_1: "html",
      hap_touch_2: "html",
      hap_touch_3: "html",
    };
    await expect(fieldProblems(reading(types), plan)).resolves.toEqual([]);
  });

  it("reports a missing field, and a touch that would show its HTML tags to the reader", async () => {
    const types = { hap_email_subject: "text", hap_touch_1: "textarea", hap_touch_2: "html" };
    await expect(fieldProblems(reading(types), plan)).resolves.toEqual([
      "contact field hap_touch_1 is textarea, it must be html",
      "contact field hap_touch_3 does not exist yet",
    ]);
  });
});

describe("enrollSample", () => {
  const input = {
    contactId: "501",
    sequenceId: "42",
    senderEmail: "rep@example.test",
    userId: "77",
    plan,
  };
  const emptied = { hap_email_subject: "", hap_touch_1: "", hap_touch_2: "", hap_touch_3: "" };

  function fakeApi(overrides: Partial<Parameters<typeof enrollSample>[0]> = {}) {
    let stored: Record<string, string> = {};
    const saved: Array<Record<string, string>> = [];
    const api = {
      isContactOnCompany: vi.fn(async () => true),
      getSequenceSteps: vi.fn(async () => []),
      getActiveEnrollment: vi.fn(async () => null),
      getLastSequence: vi.fn(async () => null),
      saveContactFields: vi.fn(async (_contactId: string, fields: Record<string, string>) => {
        saved.push(fields);
        stored = { ...stored, ...fields };
      }),
      readContactFields: vi.fn(async (_contactId: string, names: string[]) =>
        Object.fromEntries(names.map((name) => [name, stored[name] ?? null])),
      ),
      enroll: vi.fn(async () => ({ id: "enr-1" })),
      ...overrides,
    };
    return { api, saved };
  }

  it("saves the sample copy, checks HubSpot kept it, then enrolls", async () => {
    const { api, saved } = fakeApi();
    await expect(enrollSample(api, input, () => {})).resolves.toBe("enr-1");
    expect(saved).toHaveLength(1);
    expect(Object.keys(saved[0] ?? {})).toEqual(Object.keys(emptied));
    expect(api.enroll).toHaveBeenCalledWith({
      contactId: "501",
      sequenceId: "42",
      senderEmail: "rep@example.test",
      userId: "77",
    });
  });

  it("stops before enrolling when HubSpot did not keep the copy as written", async () => {
    const { api } = fakeApi({
      readContactFields: vi.fn(async (_contactId: string, names: string[]) =>
        Object.fromEntries(names.map((name) => [name, "<p>Something else</p>"])),
      ),
    });
    await expect(enrollSample(api, input, () => {})).rejects.toThrow("HubSpot did not keep");
    expect(api.enroll).not.toHaveBeenCalled();
  });

  it("will not send the sample again to a contact who already went through the sequence", async () => {
    const { api, saved } = fakeApi({
      getLastSequence: vi.fn(async () => ({ sequenceId: "42", enrolledAt: new Date() })),
    });
    await expect(enrollSample(api, input, () => {})).rejects.toThrow(
      "already went through sequence 42",
    );
    expect(saved).toHaveLength(0);
    expect(api.enroll).not.toHaveBeenCalled();
  });

  it("empties the sample copy again when HubSpot refuses the enrollment", async () => {
    const refusal = new HubSpotApiError(400, "SequenceError.UNSUBSCRIBED");
    const { api, saved } = fakeApi({
      enroll: vi.fn(async () => {
        throw refusal;
      }),
    });
    await expect(enrollSample(api, input, () => {})).rejects.toBe(refusal);
    expect(saved).toHaveLength(2);
    expect(saved[1]).toEqual(emptied);
  });

  it("keeps the copy when the answer is lost, because HubSpot may still send it", async () => {
    const lost = new HubSpotApiError(504);
    const { api, saved } = fakeApi({
      enroll: vi.fn(async () => {
        throw lost;
      }),
    });
    await expect(enrollSample(api, input, () => {})).rejects.toBe(lost);
    expect(saved).toHaveLength(1);
  });
});
