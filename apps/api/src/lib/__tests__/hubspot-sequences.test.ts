import { describe, expect, it, vi } from "vitest";
import { HubSpotApiError, HubSpotSequenceApi } from "../hubspot-sequences";

function apiReturning(status: number, body: unknown) {
  const authedFetch = vi.fn(
    async (_url: string, _init: RequestInit) =>
      new Response(typeof body === "string" ? body : JSON.stringify(body), { status }),
  );
  return { api: new HubSpotSequenceApi(authedFetch), authedFetch };
}

describe("HubSpotSequenceApi", () => {
  it("enrolls one contact as the acting user", async () => {
    const { api, authedFetch } = apiReturning(200, { id: "enr-1", toEmail: "ada@example.test" });
    await expect(
      api.enroll({
        contactId: "501",
        sequenceId: "319467613",
        senderEmail: "rep@example.test",
        userId: "77",
      }),
    ).resolves.toEqual({ id: "enr-1" });
    const [url, init] = authedFetch.mock.calls[0] ?? [];
    expect(url).toBe("https://api.hubapi.com/automation/sequences/2026-09/enrollments?userId=77");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({
      contactId: "501",
      sequenceId: "319467613",
      senderEmail: "rep@example.test",
    });
    expect(authedFetch).toHaveBeenCalledTimes(1);
  });

  it("raises the HubSpot status when an enrollment is refused, without retrying", async () => {
    const { api, authedFetch } = apiReturning(403, { category: "MISSING_SCOPES" });
    const error = await api
      .enroll({ contactId: "1", sequenceId: "2", senderEmail: "a@example.test", userId: "3" })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HubSpotApiError);
    expect(error).toMatchObject({ status: 403, code: "MISSING_SCOPES" });
    expect(authedFetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["category", { category: "VALIDATION_ERROR" }, "VALIDATION_ERROR"],
    [
      "errorType",
      { message: "Contact has unsubscribed", errorType: "SequenceError.UNSUBSCRIBED" },
      "SequenceError.UNSUBSCRIBED",
    ],
    [
      "subCategory, over category",
      {
        category: "BAD_REQUEST",
        subCategory: "SequenceStandardFriendlyError.PUBLIC_ENROLL_NO_CONNECTED_EMAILS",
      },
      "SequenceStandardFriendlyError.PUBLIC_ENROLL_NO_CONNECTED_EMAILS",
    ],
  ])("keeps HubSpot's reason when it comes in %s", async (_field, body, code) => {
    const { api } = apiReturning(400, body);
    const error = await api
      .enroll({ contactId: "1", sequenceId: "2", senderEmail: "a@example.test", userId: "3" })
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 400, code, message: `hubspot: 400 ${code}` });
  });

  it("reads 404 as 'not in a sequence' even though HubSpot sends no JSON", async () => {
    const { api, authedFetch } = apiReturning(404, "<html>not found</html>");
    await expect(api.getActiveEnrollment("501")).resolves.toBeNull();
    expect(authedFetch.mock.calls[0]?.[0]).toBe(
      "https://api.hubapi.com/automation/sequences/2026-09/enrollments/contact/501",
    );
  });

  it("returns who started the active enrollment and when", async () => {
    const { api } = apiReturning(200, {
      id: "enr-9",
      sequenceId: "42",
      enrolledBy: "77",
      enrolledAt: "2026-12-19T10:00:00.000Z",
    });
    await expect(api.getActiveEnrollment("501")).resolves.toEqual({
      id: "enr-9",
      sequenceId: "42",
      enrolledBy: "77",
      enrolledAt: new Date("2026-12-19T10:00:00.000Z"),
    });
  });

  it("never mistakes an error for 'not enrolled'", async () => {
    const { api } = apiReturning(500, "oops");
    await expect(api.getActiveEnrollment("501")).rejects.toMatchObject({ status: 500 });
  });

  it("reads the last sequence HubSpot remembers for a contact", async () => {
    const { api, authedFetch } = apiReturning(200, {
      properties: {
        hs_latest_sequence_enrolled: "278452109",
        hs_latest_sequence_enrolled_date: "2025-07-09T14:38:36.663Z",
      },
    });
    await expect(api.getLastSequence("501")).resolves.toEqual({
      sequenceId: "278452109",
      enrolledAt: new Date("2025-07-09T14:38:36.663Z"),
    });
    expect(authedFetch.mock.calls[0]?.[0]).toContain("/contacts/501?properties=hs_latest_sequence");
    const never = apiReturning(200, { properties: { hs_latest_sequence_enrolled: null } });
    await expect(never.api.getLastSequence("501")).resolves.toBeNull();
  });

  it("looks up a contact's companies from the contact's side", async () => {
    const { api, authedFetch } = apiReturning(200, { results: [{ toObjectId: 9526573662 }] });
    await expect(api.isContactOnCompany("501", "9526573662")).resolves.toBe(true);
    await expect(
      apiReturning(200, { results: [{ toObjectId: 1 }] }).api.isContactOnCompany("501", "9"),
    ).resolves.toBe(false);
    expect(authedFetch.mock.calls[0]?.[0]).toBe(
      "https://api.hubapi.com/crm/objects/2026-09/contacts/501/associations/companies?limit=500",
    );
  });

  it("reads the steps of a sequence as the acting user", async () => {
    const steps = [{ stepOrder: 0, actionType: "EMAIL" }];
    const { api, authedFetch } = apiReturning(200, { id: "42", steps });
    await expect(api.getSequenceSteps("42", "77")).resolves.toEqual(steps);
    expect(authedFetch.mock.calls[0]?.[0]).toBe(
      "https://api.hubapi.com/automation/sequences/2026-09/42?userId=77",
    );
  });

  it("puts a time limit on every call: 10 s to read or save, 20 s to enroll", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    try {
      const { api, authedFetch } = apiReturning(200, { id: "1", results: [], steps: [] });
      await api.isContactOnCompany("1", "2");
      await api.getSequenceSteps("1", "2");
      await api.getActiveEnrollment("1");
      await api.saveContactFields("1", {});
      await api.readContactFields("1", []);
      await api.enroll({ contactId: "1", sequenceId: "2", senderEmail: "a@b.test", userId: "3" });
      expect(authedFetch).toHaveBeenCalledTimes(6);
      const limited = timeout.mock.results.map((result) => result.value);
      for (const [, init] of authedFetch.mock.calls) expect(limited).toContain(init.signal);
      expect(timeout.mock.calls.map(([ms]) => ms)).toEqual([
        10_000, 10_000, 10_000, 10_000, 10_000, 20_000,
      ]);
    } finally {
      timeout.mockRestore();
    }
  });

  it("saves and reads back only the requested contact fields", async () => {
    const save = apiReturning(200, { id: "501", properties: {} });
    await save.api.saveContactFields("501", { hap_touch_1: "<p>Hi</p>" });
    const [url, init] = save.authedFetch.mock.calls[0] ?? [];
    expect(url).toBe("https://api.hubapi.com/crm/objects/2026-09/contacts/501");
    expect(init?.method).toBe("PATCH");
    expect(JSON.parse(String(init?.body))).toEqual({ properties: { hap_touch_1: "<p>Hi</p>" } });

    const read = apiReturning(200, {
      id: "501",
      properties: { hap_touch_1: "<p>Hi</p>", hap_touch_2: "<p>Old</p>", hs_object_id: "501" },
    });
    await expect(read.api.readContactFields("501", ["hap_touch_1"])).resolves.toEqual({
      hap_touch_1: "<p>Hi</p>",
    });
    expect(read.authedFetch.mock.calls[0]?.[0]).toBe(
      "https://api.hubapi.com/crm/objects/2026-09/contacts/501?properties=hap_touch_1",
    );
  });
});
