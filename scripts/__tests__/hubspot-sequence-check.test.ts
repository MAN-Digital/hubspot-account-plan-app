import { describe, expect, it, vi } from "vitest";
import {
  createMissingFields,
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
