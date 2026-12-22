/**
 * HubSpot sequence enrollment and the contact fields it reads.
 *
 * Takes an already-authenticated fetch so the per-tenant OAuth client and the
 * operator's live-test script run the same code.
 */

const HUBSPOT_API_ROOT = "https://api.hubapi.com";
const SEQUENCES_PATH = "/automation/sequences/2026-09";
const CONTACTS_PATH = "/crm/objects/2026-09/contacts";
const READ_TIMEOUT_MS = 10_000;
const ENROLL_TIMEOUT_MS = 20_000;

export type AuthedFetch = (url: string, init: RequestInit) => Promise<Response>;

/** HubSpot answered, and the answer was an error. */
export class HubSpotApiError extends Error {
  constructor(
    public readonly status: number,
    /** HubSpot's own reason, such as `MISSING_SCOPES` or `SequenceError.UNSUBSCRIBED`. */
    public readonly code?: string,
  ) {
    super(`hubspot: ${status}${code ? ` ${code}` : ""}`);
    this.name = "HubSpotApiError";
  }
}

/** HubSpot puts its reason in a different field depending on the API. Takes the most specific. */
function reasonIn(body: unknown): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const fields = body as Record<string, unknown>;
  for (const name of ["subCategory", "errorType", "category"]) {
    if (typeof fields[name] === "string" && fields[name]) return fields[name];
  }
  return undefined;
}

export type SequenceEnrollment = {
  id: string;
  sequenceId: string;
  /** HubSpot user id of whoever started it. */
  enrolledBy: string | null;
  enrolledAt: Date | null;
};

export type SequenceStep = {
  stepOrder: number;
  actionType: string;
  emailPattern?: { threadEmailToStepOrder?: number | null };
  taskPattern?: { taskType?: string };
};

export type EnrollInput = {
  contactId: string;
  sequenceId: string;
  /** Must be an inbox this user has connected to HubSpot. */
  senderEmail: string;
  userId: string;
};

export class HubSpotSequenceApi {
  constructor(private readonly authedFetch: AuthedFetch) {}

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    timeoutMs = READ_TIMEOUT_MS,
  ): Promise<T> {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await this.authedFetch(`${HUBSPOT_API_ROOT}${path}`, {
      method,
      headers,
      signal: AbortSignal.timeout(timeoutMs),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!res.ok) {
      throw new HubSpotApiError(res.status, reasonIn(await res.json().catch(() => null)));
    }
    return (await res.json()) as T;
  }

  /** Asked from the contact's side: a large company has too many contacts to list. */
  async isContactOnCompany(contactId: string, companyId: string): Promise<boolean> {
    const found = await this.request<{ results?: Array<{ toObjectId: string | number }> }>(
      "GET",
      `${CONTACTS_PATH}/${encodeURIComponent(contactId)}/associations/companies?limit=500`,
    );
    return (found.results ?? []).some((company) => String(company.toObjectId) === companyId);
  }

  async getSequenceSteps(sequenceId: string, userId: string): Promise<SequenceStep[]> {
    const sequence = await this.request<{ steps?: SequenceStep[] }>(
      "GET",
      `${SEQUENCES_PATH}/${encodeURIComponent(sequenceId)}?userId=${encodeURIComponent(userId)}`,
    );
    return sequence.steps ?? [];
  }

  /** A contact can be in one sequence at a time. HubSpot answers 404 for "in none". */
  async getActiveEnrollment(contactId: string): Promise<SequenceEnrollment | null> {
    try {
      const found = await this.request<{
        id: string;
        sequenceId: string;
        enrolledBy?: string | null;
        enrolledAt?: string | null;
      }>("GET", `${SEQUENCES_PATH}/enrollments/contact/${encodeURIComponent(contactId)}`);
      return {
        id: String(found.id),
        sequenceId: String(found.sequenceId),
        enrolledBy: found.enrolledBy ? String(found.enrolledBy) : null,
        enrolledAt: found.enrolledAt ? new Date(found.enrolledAt) : null,
      };
    } catch (error) {
      if (error instanceof HubSpotApiError && error.status === 404) return null;
      throw error;
    }
  }

  /** The latest sequence HubSpot keeps on the contact, also after it has ended. */
  async getLastSequence(
    contactId: string,
  ): Promise<{ sequenceId: string; enrolledAt: Date } | null> {
    const id = "hs_latest_sequence_enrolled";
    const date = "hs_latest_sequence_enrolled_date";
    const fields = await this.readContactFields(contactId, [id, date]);
    if (!fields[id] || !fields[date]) return null;
    return { sequenceId: fields[id], enrolledAt: new Date(fields[date]) };
  }

  /** Starts sending. Never retried here: a lost answer must not become a second send. */
  async enroll(input: EnrollInput): Promise<{ id: string }> {
    const { userId, contactId, sequenceId, senderEmail } = input;
    const created = await this.request<{ id: string }>(
      "POST",
      `${SEQUENCES_PATH}/enrollments?userId=${encodeURIComponent(userId)}`,
      { contactId, sequenceId, senderEmail },
      ENROLL_TIMEOUT_MS,
    );
    return { id: String(created.id) };
  }

  async saveContactFields(contactId: string, properties: Record<string, string>): Promise<void> {
    await this.request("PATCH", `${CONTACTS_PATH}/${encodeURIComponent(contactId)}`, {
      properties,
    });
  }

  async readContactFields(
    contactId: string,
    names: string[],
  ): Promise<Record<string, string | null>> {
    const query = new URLSearchParams({ properties: names.join(",") });
    const contact = await this.request<{ properties?: Record<string, string | null> }>(
      "GET",
      `${CONTACTS_PATH}/${encodeURIComponent(contactId)}?${query}`,
    );
    return Object.fromEntries(names.map((name) => [name, contact.properties?.[name] ?? null]));
  }
}
