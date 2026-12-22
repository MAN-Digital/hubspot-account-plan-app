import { randomUUID } from "node:crypto";
import {
  createDatabase,
  type Database,
  outreachAngles,
  outreachConfig,
  outreachDrafts,
  outreachSequenceEnrollments,
  sql,
  tenants,
  tenantUsers,
  usageEvents,
} from "@hap/db";
import { eq, like } from "drizzle-orm";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createRestrictedDatabase } from "../../__tests__/helpers/rls-role";
import { HubSpotApiError, type SequenceEnrollment } from "../../lib/hubspot-sequences";
import { type TenantScopedDatabase, withTenantTxHandle } from "../../lib/tenant-tx";
import type { SequenceDeliveryClient } from "../../services/outreach/enroll";
import { createOutreachEnrollmentRoutes } from "../outreach-enrollment";

const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgresql://hap:hap_local_dev@localhost:5433/hap_dev";
const admin = createDatabase(DATABASE_URL);
let appDb: Database;
let recordsDb: Database;
const PORTAL_PREFIX = `enrollroute-${randomUUID().slice(0, 8)}-`;

const SLOTS = [
  { channel: "email", property: "hap_touch_1" },
  { channel: "linkedin", property: "hap_touch_2" },
  { channel: "email", property: "hap_touch_3" },
];
const settingsFor = (byAngle: object) => ({
  hubspotSequences: { subjectProperty: "hap_email_subject", byAngle },
});
const SETTINGS = settingsFor({ direct: { sequenceId: "9001", slots: SLOTS } });

const steps = (name = "Ada") => [
  { id: "s1", channel: "email", subject: "RevOps hiring", body: `Hi ${name},\n\nSaw the roles.` },
  { id: "s2", channel: "linkedin", body: "Happy to connect." },
  { id: "s3", channel: "email", body: "Following up." },
];
const copyFor = (person: string, personSteps: object[] = steps()) => ({
  people: { [person]: { contactId: "501", steps: personSteps } },
});

/** In-memory HubSpot: one active sequence per contact, fields filled in at enrollment. */
class FakeHubSpot implements SequenceDeliveryClient {
  calls: string[] = [];
  fields: Record<string, string> = {};
  active: SequenceEnrollment | null = null;
  /** What HubSpot keeps on the contact, also after the sequence has ended. */
  last: { sequenceId: string; enrolledAt: Date } | null = null;
  sent: Array<{ senderEmail: string; sequenceId: string; copy: Record<string, string> }> = [];
  onCompany = true;
  dropWrites = false;
  /** HubSpot can take a moment before it shows a new enrollment anywhere. */
  lagging = false;
  refuse: Error | null = null;
  touches: Record<string, string[]> = { "9001": ["email", "linkedin", "email"] };
  afterRead: (() => Promise<void>) | null = null;
  /** Runs once HubSpot has accepted the enrollment, before the app hears back. */
  afterAccept: (() => Promise<void>) | null = null;

  async isContactOnCompany() {
    this.calls.push("company");
    return this.onCompany;
  }
  async getSequenceSteps(sequenceId: string) {
    this.calls.push("sequence");
    return (this.touches[sequenceId] ?? []).map((channel, stepOrder) =>
      channel === "email"
        ? { stepOrder, actionType: "EMAIL", emailPattern: { threadEmailToStepOrder: 0 } }
        : { stepOrder, actionType: "TASK", taskPattern: { taskType: "LINKED_IN_MESSAGE" } },
    );
  }
  async getActiveEnrollment() {
    this.calls.push("status");
    return this.lagging ? null : this.active;
  }
  async getLastSequence() {
    this.calls.push("last");
    return this.lagging ? null : this.last;
  }
  async saveContactFields(_id: string, properties: Record<string, string>) {
    this.calls.push("save");
    if (!this.dropWrites) Object.assign(this.fields, properties);
  }
  async readContactFields(_id: string, names: string[]) {
    this.calls.push("read");
    const stored = Object.fromEntries(names.map((n) => [n, this.fields[n] || null]));
    await this.afterRead?.();
    return stored;
  }
  async enroll(input: { sequenceId: string; senderEmail: string; userId: string }) {
    this.calls.push("enroll");
    if (this.refuse) throw this.refuse;
    if (this.active) throw new HubSpotApiError(400, "VALIDATION_ERROR");
    const { sequenceId, senderEmail } = input;
    this.sent.push({ sequenceId, senderEmail, copy: { ...this.fields } });
    const id = `enr-${this.sent.length}`;
    this.active = { id, sequenceId, enrolledBy: input.userId, enrolledAt: new Date() };
    this.last = { sequenceId, enrolledAt: new Date() };
    await this.afterAccept?.();
    return { id };
  }
}
const lostAnswer = async () => {
  throw new TypeError("socket hang up");
};

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("expected a row");
  return value;
}

type SeedOptions = {
  draft?: Partial<typeof outreachDrafts.$inferInsert>;
  user?: Partial<typeof tenantUsers.$inferInsert> | null;
  settings?: object;
  angle?: Partial<typeof outreachAngles.$inferInsert>;
};

async function addDraft(
  tenantId: string,
  values: Partial<typeof outreachDrafts.$inferInsert> = {},
): Promise<string> {
  const [draft] = await admin
    .insert(outreachDrafts)
    .values({
      tenantId,
      companyId: "co-1",
      angleKey: "direct",
      status: "approved",
      approvedBy: "77",
      copy: copyFor("ada"),
      ...values,
    })
    .returning();
  return required(draft).id;
}

async function seed(options: SeedOptions = {}) {
  const [tenant] = await admin
    .insert(tenants)
    .values({ hubspotPortalId: `${PORTAL_PREFIX}${randomUUID().slice(0, 8)}`, name: "Enroll" })
    .returning();
  const tenantId = required(tenant).id;
  if (options.user !== null) {
    await admin
      .insert(tenantUsers)
      .values({ tenantId, hubspotUserId: "77", email: "ann@example.test", ...options.user });
  }
  await admin
    .insert(tenantUsers)
    .values({ tenantId, hubspotUserId: "88", email: "bob@example.test" });
  await admin
    .insert(outreachAngles)
    .values({ tenantId, angleKey: "direct", name: "Direct", goal: "Meet", ...options.angle });
  await admin.insert(outreachConfig).values({ tenantId, settings: options.settings ?? SETTINGS });
  return { tenantId, draftId: await addDraft(tenantId, options.draft) };
}

type PostOptions = { companyId?: string; userId?: string | null; userEmail?: string | null };
async function post(
  tenantId: string,
  hubspot: FakeHubSpot,
  body: object,
  { companyId = "co-1", userId = "77", userEmail }: PostOptions = {},
) {
  const email =
    userEmail === undefined
      ? userId === "88"
        ? "Bob@example.test"
        : "ann@example.test"
      : userEmail;
  const app = new Hono<{
    Variables: {
      tenantId?: string;
      userId?: string;
      userEmail?: string;
      db?: TenantScopedDatabase;
    };
  }>();
  app.use("*", async (c, next) => {
    c.set("tenantId", tenantId);
    if (userId) c.set("userId", userId);
    if (email) c.set("userEmail", email);
    const handle = await withTenantTxHandle(appDb, tenantId, recordsDb);
    c.set("db", handle);
    await next();
    await handle.release();
  });
  app.route("/api/outreach", createOutreachEnrollmentRoutes({ clientFor: () => hubspot }));
  const res = await app.request(`/api/outreach/${companyId}/sequence-enrollments`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const records = (tenantId: string) =>
  admin
    .select()
    .from(outreachSequenceEnrollments)
    .where(eq(outreachSequenceEnrollments.tenantId, tenantId));
/** As if the attempt had started earlier. */
const age = (tenantId: string, minutes = 10) =>
  admin
    .update(outreachSequenceEnrollments)
    .set({ attemptedAt: sql`now() - make_interval(mins => ${minutes})` })
    .where(eq(outreachSequenceEnrollments.tenantId, tenantId));

const cleanup = () =>
  admin.delete(tenants).where(like(tenants.hubspotPortalId, `${PORTAL_PREFIX}%`));
beforeAll(async () => {
  appDb = await createRestrictedDatabase(DATABASE_URL);
  recordsDb = await createRestrictedDatabase(DATABASE_URL);
});
beforeEach(cleanup);
afterAll(cleanup);

describe("sending approved copy", () => {
  it("sends the approved copy from the rep's own address and records it", async () => {
    const { tenantId, draftId } = await seed();
    const hubspot = new FakeHubSpot();
    const res = await post(tenantId, hubspot, { draftId, personKey: "ada" });

    expect(res).toMatchObject({ status: 201, body: { enrollmentId: "enr-1", sequenceId: "9001" } });
    const copy = {
      hap_email_subject: "RevOps hiring",
      hap_touch_1: "<p>Hi Ada,</p><p>Saw the roles.</p>",
      hap_touch_2: "<p>Happy to connect.</p>",
      hap_touch_3: "<p>Following up.</p>",
    };
    expect(hubspot.sent).toEqual([{ sequenceId: "9001", senderEmail: "ann@example.test", copy }]);
    expect(await records(tenantId)).toMatchObject([
      {
        companyId: "co-1",
        contactId: "501",
        personKey: "ada",
        angleKey: "direct",
        draftId,
        sequenceId: "9001",
        senderEmail: "ann@example.test",
        hubspotUserId: "77",
        fields: copy,
        status: "enrolled",
        hubspotEnrollmentId: "enr-1",
      },
    ]);
    const events = await admin.select().from(usageEvents).where(eq(usageEvents.tenantId, tenantId));
    expect(events).toMatchObject([{ actionType: "sequence_enrollment", result: "enrolled" }]);
  });

  it("never takes copy or a sender from the request", async () => {
    const { tenantId, draftId } = await seed();
    const hubspot = new FakeHubSpot();
    const res = await post(tenantId, hubspot, {
      draftId,
      personKey: "ada",
      senderEmail: "boss@example.test",
    });
    expect(res.status).toBe(400);
    expect(hubspot.calls).toEqual([]);
  });

  it("empties touches left over from a longer sequence", async () => {
    const { tenantId, draftId } = await seed({
      settings: settingsFor({
        direct: { sequenceId: "9001", slots: SLOTS },
        short: { sequenceId: "9002", slots: SLOTS.slice(0, 1) },
      }),
    });
    await admin
      .insert(outreachAngles)
      .values({ tenantId, angleKey: "short", name: "Short", goal: "Meet" });
    const hubspot = new FakeHubSpot();
    hubspot.touches["9002"] = ["email"];
    await post(tenantId, hubspot, { draftId, personKey: "ada" });
    hubspot.active = null;

    const shortDraft = await addDraft(tenantId, {
      angleKey: "short",
      copy: copyFor("ada", [{ id: "n1", channel: "email", subject: "New", body: "New copy" }]),
    });
    expect((await post(tenantId, hubspot, { draftId: shortDraft, personKey: "ada" })).status).toBe(
      201,
    );
    expect(hubspot.sent[1]?.copy).toEqual({
      hap_email_subject: "New",
      hap_touch_1: "<p>New copy</p>",
      hap_touch_2: "",
      hap_touch_3: "",
    });
  });
});

describe("refusing before anything is sent", () => {
  it.each([
    ["a draft still in review", { draft: { status: "in_review" } }, 409, "draft_not_approved"],
    [
      "a draft being rebuilt",
      { draft: { status: "rebuild_requested" } },
      409,
      "draft_not_approved",
    ],
    ["an approval without a name", { draft: { approvedBy: null } }, 409, "draft_not_approved"],
    ["copy in an unknown shape", { draft: { copy: { foo: 1 } } }, 422, "draft_copy_invalid"],
    ["a disabled angle", { angle: { enabledForReps: false } }, 403, "angle_disabled"],
    ["an angle without a sequence", { settings: {} }, 422, "sequence_not_configured"],
    ["someone not set up in the app", { user: null }, 403, "app_user_not_configured"],
    [
      "a user whose access is off",
      { user: { appAccessEnabled: false } },
      403,
      "app_access_disabled",
    ],
    ["a user without a sending address", { user: { email: null } }, 422, "sender_email_missing"],
    [
      "an address that is not the rep's",
      { user: { email: "boss@example.test" } },
      403,
      "sender_email_mismatch",
    ],
    [
      "copy that does not match the sequence",
      { draft: { copy: copyFor("ada", steps().slice(0, 2)) } },
      422,
      "copy_does_not_match_sequence",
    ],
  ] as Array<
    [string, SeedOptions, number, string]
  >)("refuses %s without touching HubSpot", async (_name, options, status, error) => {
    const { tenantId, draftId } = await seed(options);
    const hubspot = new FakeHubSpot();
    const res = await post(tenantId, hubspot, { draftId, personKey: "ada" });
    expect(res).toEqual({ status, body: expect.objectContaining({ error }) });
    expect(hubspot.calls).toEqual([]);
    expect(await records(tenantId)).toEqual([]);
  });

  it("refuses when HubSpot did not sign the rep's address", async () => {
    const { tenantId, draftId } = await seed();
    const hubspot = new FakeHubSpot();
    const res = await post(tenantId, hubspot, { draftId, personKey: "ada" }, { userEmail: null });
    expect(res).toMatchObject({ status: 403, body: { error: "sender_email_mismatch" } });
    expect(hubspot.calls).toEqual([]);
  });

  it("cannot reach another tenant's or another company's draft", async () => {
    const other = await seed();
    const mine = await seed();
    const hubspot = new FakeHubSpot();
    const theirs = { draftId: other.draftId, personKey: "ada" };
    expect((await post(mine.tenantId, hubspot, theirs)).status).toBe(404);
    const own = { draftId: mine.draftId, personKey: "ada" };
    expect((await post(mine.tenantId, hubspot, own, { companyId: "co-2" })).status).toBe(404);
    expect(hubspot.calls).toEqual([]);
  });

  it("refuses a contact who does not belong to this company", async () => {
    const { tenantId, draftId } = await seed();
    const hubspot = new FakeHubSpot();
    hubspot.onCompany = false;
    const res = await post(tenantId, hubspot, { draftId, personKey: "ada" });
    expect(res).toMatchObject({ status: 422, body: { error: "contact_not_on_company" } });
    expect(hubspot.calls).toEqual(["company"]);
  });

  it("refuses when the sequence was changed in HubSpot", async () => {
    const { tenantId, draftId } = await seed();
    const hubspot = new FakeHubSpot();
    hubspot.touches["9001"] = ["email", "linkedin", "email", "email"];
    const res = await post(tenantId, hubspot, { draftId, personKey: "ada" });
    expect(res).toMatchObject({ status: 422, body: { error: "sequence_changed_in_hubspot" } });
    expect(hubspot.calls).not.toContain("save");
  });

  it("refuses a contact who is already in a sequence, and leaves their fields alone", async () => {
    const { tenantId, draftId } = await seed();
    const hubspot = new FakeHubSpot();
    hubspot.active = { id: "x", sequenceId: "123", enrolledBy: "5", enrolledAt: new Date() };
    const res = await post(tenantId, hubspot, { draftId, personKey: "ada" });
    expect(res).toMatchObject({ status: 409, body: { error: "contact_already_in_sequence" } });
    expect(hubspot.calls).not.toContain("save");
  });

  it("does not enroll when HubSpot did not keep the new copy", async () => {
    const { tenantId, draftId } = await seed();
    const hubspot = new FakeHubSpot();
    hubspot.fields = { hap_touch_1: "<p>Old campaign</p>" };
    hubspot.dropWrites = true;
    const res = await post(tenantId, hubspot, { draftId, personKey: "ada" });
    expect(res).toMatchObject({ status: 424, body: { error: "copy_not_saved" } });
    expect(hubspot.sent).toEqual([]);
  });

  it("does not send when the approval is withdrawn while the checks run", async () => {
    const { tenantId, draftId } = await seed();
    const hubspot = new FakeHubSpot();
    hubspot.afterRead = async () => {
      await admin
        .update(outreachDrafts)
        .set({ status: "rebuild_requested" })
        .where(eq(outreachDrafts.id, draftId));
    };
    const res = await post(tenantId, hubspot, { draftId, personKey: "ada" });
    expect(res).toMatchObject({ status: 409, body: { error: "draft_not_approved" } });
    expect(hubspot.sent).toEqual([]);
  });

  it("does not send when different copy is approved while the checks run", async () => {
    const { tenantId, draftId } = await seed();
    const hubspot = new FakeHubSpot();
    hubspot.afterRead = async () => {
      await admin
        .update(outreachDrafts)
        .set({ copy: copyFor("ada", steps("Ada Lovelace")) })
        .where(eq(outreachDrafts.id, draftId));
    };
    const res = await post(tenantId, hubspot, { draftId, personKey: "ada" });
    expect(res).toMatchObject({ status: 409, body: { error: "draft_changed" } });
    expect(hubspot.sent).toEqual([]);
  });

  it.each([
    ["an unsubscribed contact", "SequenceError.UNSUBSCRIBED", 422, "contact_unsubscribed"],
    [
      "a contact who opted out of one-to-one email",
      "SequenceError.UNSUBSCRIBED_PERSONAL",
      422,
      "contact_unsubscribed",
    ],
    ["a bounced address", "SequenceError.BOUNCED", 422, "contact_cannot_receive_email"],
    [
      "an address once marked as spam",
      "SequenceError.PREVIOUSLY_MARKED_AS_SPAM",
      422,
      "contact_cannot_receive_email",
    ],
    [
      "a sender without a connected inbox",
      "SequenceStandardFriendlyError.PUBLIC_ENROLL_NO_CONNECTED_EMAILS",
      422,
      "sender_inbox_not_connected",
    ],
    [
      "a contact HubSpot finds in a sequence",
      "SequenceError.ALREADY_ENROLLED",
      409,
      "contact_already_in_sequence",
    ],
    [
      "a reason the app does not know",
      "SequenceError.SOMETHING_NEW",
      424,
      "hubspot_enrollment_refused",
    ],
  ] as Array<
    [string, string, number, string]
  >)("says why HubSpot refused %s, and records that nothing was sent", async (_name, code, status, error) => {
    const { tenantId, draftId } = await seed();
    const hubspot = new FakeHubSpot();
    hubspot.refuse = new HubSpotApiError(400, code);
    const res = await post(tenantId, hubspot, { draftId, personKey: "ada" });
    expect(res).toEqual({ status, body: { error, detail: code } });
    expect(hubspot.sent).toEqual([]);
    expect(await records(tenantId)).toMatchObject([{ status: "failed", failureReason: error }]);
  });

  it("names the HTTP status when HubSpot gives no reason", async () => {
    const { tenantId, draftId } = await seed();
    const hubspot = new FakeHubSpot();
    hubspot.refuse = new HubSpotApiError(400);
    const res = await post(tenantId, hubspot, { draftId, personKey: "ada" });
    expect(res).toEqual({
      status: 424,
      body: { error: "hubspot_enrollment_refused", detail: "HTTP 400" },
    });
  });

  it("can be tried again after a refusal", async () => {
    const { tenantId, draftId } = await seed();
    const hubspot = new FakeHubSpot();
    hubspot.refuse = new HubSpotApiError(403, "MISSING_SCOPES");
    const body = { draftId, personKey: "ada" };
    expect(await post(tenantId, hubspot, body)).toMatchObject({
      status: 403,
      body: { error: "hubspot_permission_missing" },
    });
    expect(await records(tenantId)).toMatchObject([{ status: "failed" }]);
    hubspot.refuse = null;
    expect((await post(tenantId, hubspot, body)).status).toBe(201);
    expect(hubspot.sent).toHaveLength(1);
  });
});

describe("never sending twice", () => {
  const ada = (draftId: string) => ({ draftId, personKey: "ada" });

  it("enrolls once when the rep double-clicks", async () => {
    const { tenantId, draftId } = await seed();
    const hubspot = new FakeHubSpot();
    hubspot.afterAccept = () => new Promise((done) => setTimeout(done, 100));
    const results = await Promise.all([
      post(tenantId, hubspot, ada(draftId)),
      post(tenantId, hubspot, ada(draftId)),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(hubspot.sent).toHaveLength(1);
  });

  it("keeps two reps on two companies from mixing up one contact's copy", async () => {
    const { tenantId, draftId } = await seed();
    const bobs = await addDraft(tenantId, {
      companyId: "co-2",
      copy: copyFor("ada", steps("BOB COPY")),
    });
    const hubspot = new FakeHubSpot();
    let second: ReturnType<typeof post> | undefined;
    hubspot.afterRead = async () => {
      hubspot.afterRead = null;
      second = post(tenantId, hubspot, ada(bobs), { companyId: "co-2", userId: "88" });
      await second;
    };
    expect((await post(tenantId, hubspot, ada(draftId))).status).toBe(201);
    expect(await second).toMatchObject({ status: 409, body: { error: "enrollment_in_progress" } });
    expect(hubspot.sent).toMatchObject([
      {
        senderEmail: "ann@example.test",
        copy: { hap_touch_1: "<p>Hi Ada,</p><p>Saw the roles.</p>" },
      },
    ]);
  });

  it("lets only one of several campaigns have a contact at the same moment", async () => {
    const angles = ["a1", "a2", "a3", "a4", "a5", "a6"];
    const { tenantId } = await seed({
      settings: settingsFor(
        Object.fromEntries(angles.map((angle) => [angle, { sequenceId: "9001", slots: SLOTS }])),
      ),
    });
    await admin
      .insert(outreachAngles)
      .values(angles.map((angleKey) => ({ tenantId, angleKey, name: angleKey, goal: "Meet" })));
    const drafts = await Promise.all(angles.map((angleKey) => addDraft(tenantId, { angleKey })));
    const hubspot = new FakeHubSpot();
    hubspot.afterAccept = () => new Promise((done) => setTimeout(done, 100));
    const results = await Promise.all(drafts.map((id) => post(tenantId, hubspot, ada(id))));
    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409, 409, 409, 409]);
    expect(hubspot.sent).toHaveLength(1);
  });

  const unclear = { status: 409, body: { error: "enrollment_result_unknown" } };

  it("does not send again after a lost answer, however often and late the rep tries", async () => {
    const { tenantId, draftId } = await seed();
    const hubspot = new FakeHubSpot();
    hubspot.afterAccept = lostAnswer;
    expect(await post(tenantId, hubspot, ada(draftId))).toEqual(unclear);
    hubspot.afterAccept = null;
    hubspot.lagging = true; // HubSpot does not show it yet
    expect(await post(tenantId, hubspot, ada(draftId))).toEqual(unclear);
    expect(await records(tenantId)).toMatchObject([{ status: "unknown" }]);

    hubspot.lagging = false;
    hubspot.active = null; // she replied, so the sequence has ended
    await age(tenantId, 0);
    expect(await post(tenantId, hubspot, ada(draftId))).toMatchObject({
      status: 200,
      body: { enrollmentId: null, sequenceId: "9001" },
    });
    await age(tenantId, 600);
    expect((await post(tenantId, hubspot, ada(draftId))).body).toEqual({
      error: "person_already_enrolled",
    });
    expect(hubspot.sent).toHaveLength(1);
  });

  it("finds the running enrollment again after a lost answer", async () => {
    const { tenantId, draftId } = await seed();
    const hubspot = new FakeHubSpot();
    hubspot.afterAccept = lostAnswer;
    await post(tenantId, hubspot, ada(draftId));
    hubspot.afterAccept = null;
    expect(await post(tenantId, hubspot, ada(draftId))).toMatchObject({
      status: 200,
      body: { enrollmentId: "enr-1" },
    });
    expect(hubspot.sent).toHaveLength(1);
    expect(await records(tenantId)).toMatchObject([
      { status: "enrolled", hubspotEnrollmentId: "enr-1" },
    ]);
  });

  it("sends after a request that never reached HubSpot, once HubSpot has had an hour to show it", async () => {
    const { tenantId, draftId } = await seed();
    const hubspot = new FakeHubSpot();
    hubspot.last = { sequenceId: "9001", enrolledAt: new Date("2025-01-01") }; // long before
    hubspot.refuse = new TypeError("connect ETIMEDOUT");
    hubspot.lagging = true;
    await post(tenantId, hubspot, ada(draftId));
    hubspot.refuse = null;
    hubspot.lagging = false;
    hubspot.last = null;
    await age(tenantId, 55);
    expect(await post(tenantId, hubspot, ada(draftId))).toEqual(unclear);
    expect(hubspot.sent).toEqual([]);
    await age(tenantId, 65);
    expect((await post(tenantId, hubspot, ada(draftId))).status).toBe(201);
    expect(hubspot.sent).toHaveLength(1);
  });

  it("sends only once when two reps retry the same unclear attempt together", async () => {
    const { tenantId, draftId } = await seed();
    const hubspot = new FakeHubSpot();
    hubspot.refuse = new TypeError("connect ETIMEDOUT");
    await post(tenantId, hubspot, ada(draftId));
    hubspot.refuse = null;
    await age(tenantId, 65);
    hubspot.lagging = true;
    const results = await Promise.all([
      post(tenantId, hubspot, ada(draftId)),
      post(tenantId, hubspot, ada(draftId), { userId: "88" }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(hubspot.sent).toHaveLength(1);
  });

  it("keeps the contact's fields untouched for other angles while a result is unclear", async () => {
    const { tenantId, draftId } = await seed({
      settings: settingsFor({
        direct: { sequenceId: "9001", slots: SLOTS },
        short: { sequenceId: "9002", slots: SLOTS.slice(0, 1) },
      }),
    });
    await admin
      .insert(outreachAngles)
      .values({ tenantId, angleKey: "short", name: "Short", goal: "Meet" });
    const short = await addDraft(tenantId, {
      angleKey: "short",
      copy: copyFor("ada", [{ id: "n1", channel: "email", subject: "New", body: "New copy" }]),
    });
    const hubspot = new FakeHubSpot();
    hubspot.touches["9002"] = ["email"];
    hubspot.refuse = new TypeError("timed out, but HubSpot is still working on it");
    await post(tenantId, hubspot, ada(draftId));
    hubspot.refuse = null;
    const before = { ...hubspot.fields };
    expect(await post(tenantId, hubspot, ada(short))).toEqual(unclear);
    expect(hubspot.fields).toEqual(before);
    await age(tenantId, 65);
    expect((await post(tenantId, hubspot, ada(short))).status).toBe(201);
  });

  it("does not mistake someone else's enrollment for its own lost one", async () => {
    const { tenantId, draftId } = await seed();
    const hubspot = new FakeHubSpot();
    hubspot.refuse = new TypeError("connect ETIMEDOUT");
    await post(tenantId, hubspot, ada(draftId));
    hubspot.active = { id: "b", sequenceId: "9001", enrolledBy: "88", enrolledAt: new Date() };
    const other = { status: 409, body: { error: "contact_already_in_sequence" } };
    expect(await post(tenantId, hubspot, ada(draftId))).toMatchObject(other);
    const yesterday = new Date(Date.now() - 86_400_000);
    hubspot.active = { id: "old", sequenceId: "9001", enrolledBy: "77", enrolledAt: yesterday };
    expect(await post(tenantId, hubspot, ada(draftId))).toMatchObject(other);
    expect(await records(tenantId)).toMatchObject([{ status: "unknown" }]);
  });

  it("never guesses after another sequence, but frees the contact for other angles", async () => {
    const { tenantId, draftId } = await seed({
      settings: settingsFor({
        direct: { sequenceId: "9001", slots: SLOTS },
        short: { sequenceId: "9002", slots: SLOTS.slice(0, 1) },
      }),
    });
    await admin
      .insert(outreachAngles)
      .values({ tenantId, angleKey: "short", name: "Short", goal: "Meet" });
    const short = await addDraft(tenantId, {
      angleKey: "short",
      copy: copyFor("ada", [{ id: "n1", channel: "email", subject: "New", body: "New copy" }]),
    });
    const hubspot = new FakeHubSpot();
    hubspot.touches["9002"] = ["email"];
    hubspot.refuse = new TypeError("connect ETIMEDOUT");
    await post(tenantId, hubspot, ada(draftId));
    hubspot.refuse = null;
    hubspot.last = { sequenceId: "555", enrolledAt: new Date() }; // a rep did this by hand

    expect(await post(tenantId, hubspot, ada(draftId))).toEqual(unclear);
    expect(await post(tenantId, hubspot, ada(short))).toEqual(unclear);
    await age(tenantId, 65);
    expect(await post(tenantId, hubspot, ada(draftId))).toEqual(unclear);
    expect(await post(tenantId, hubspot, ada(draftId))).toEqual(unclear);
    expect(hubspot.sent).toEqual([]);
    expect((await post(tenantId, hubspot, ada(short))).status).toBe(201);
    expect(hubspot.sent).toMatchObject([{ sequenceId: "9002" }]);
    expect((await records(tenantId)).map((r) => [r.angleKey, r.status]).sort()).toEqual([
      ["direct", "unresolved"],
      ["short", "enrolled"],
    ]);
  });

  it("tells a second rep that a colleague's enrollment went out, not that theirs did", async () => {
    const { tenantId, draftId } = await seed();
    const bobs = await addDraft(tenantId, { companyId: "co-2" });
    const hubspot = new FakeHubSpot();
    hubspot.afterAccept = lostAnswer;
    await post(tenantId, hubspot, ada(draftId));
    hubspot.afterAccept = null;
    expect(await post(tenantId, hubspot, ada(bobs), { companyId: "co-2", userId: "88" })).toEqual({
      status: 409,
      body: { error: "person_already_enrolled" },
    });
    expect(await records(tenantId)).toMatchObject([
      { status: "enrolled", hubspotUserId: "77", companyId: "co-1" },
    ]);
  });

  it("trusts HubSpot's own memory when the app has no record of an earlier send", async () => {
    const { tenantId, draftId } = await seed();
    const hubspot = new FakeHubSpot();
    hubspot.last = { sequenceId: "9001", enrolledAt: new Date("2026-01-05") };
    expect((await post(tenantId, hubspot, ada(draftId))).body).toEqual({
      error: "person_already_enrolled",
    });
    expect(hubspot.calls).not.toContain("save");
  });

  it("keeps the attempt on record when the process dies after HubSpot accepted", async () => {
    const { tenantId, draftId } = await seed();
    const hubspot = new FakeHubSpot();
    let seen: string | undefined;
    hubspot.afterAccept = async () => {
      seen = (await records(tenantId))[0]?.status;
      await admin
        .update(outreachSequenceEnrollments)
        .set({ attemptId: randomUUID() }) // the dead process can no longer write its result
        .where(eq(outreachSequenceEnrollments.tenantId, tenantId));
    };
    expect((await post(tenantId, hubspot, ada(draftId))).body).toEqual({
      error: "enrollment_result_unknown",
    });
    expect(seen).toBe("sending");

    hubspot.afterAccept = null;
    expect((await post(tenantId, hubspot, ada(draftId))).body).toMatchObject({
      error: "enrollment_in_progress",
    });
    await age(tenantId);
    hubspot.active = null;
    hubspot.last = { sequenceId: "9001", enrolledAt: new Date() };
    expect((await post(tenantId, hubspot, ada(draftId))).status).toBe(200);
    expect(await records(tenantId)).toMatchObject([{ status: "enrolled" }]);
    expect(hubspot.sent).toHaveLength(1);
  });

  it("lets go of an attempt that died before sending", async () => {
    const { tenantId, draftId } = await seed();
    const hubspot = new FakeHubSpot();
    hubspot.refuse = new HubSpotApiError(400);
    await post(tenantId, hubspot, ada(draftId));
    await admin
      .update(outreachSequenceEnrollments)
      .set({ status: "preparing" })
      .where(eq(outreachSequenceEnrollments.tenantId, tenantId));
    hubspot.refuse = null;
    expect((await post(tenantId, hubspot, ada(draftId))).body).toMatchObject({
      error: "enrollment_in_progress",
    });
    await age(tenantId);
    expect((await post(tenantId, hubspot, ada(draftId))).status).toBe(201);
  });

  it("records the send even when the draft is deleted meanwhile", async () => {
    const { tenantId, draftId } = await seed();
    const hubspot = new FakeHubSpot();
    hubspot.afterAccept = async () => {
      await admin.delete(outreachDrafts).where(eq(outreachDrafts.id, draftId));
    };
    expect((await post(tenantId, hubspot, ada(draftId))).status).toBe(201);
    expect(await records(tenantId)).toMatchObject([{ status: "enrolled", draftId: null }]);
  });

  it("counts a contact as enrolled whatever the sequence, person key or company", async () => {
    const { tenantId, draftId } = await seed();
    const hubspot = new FakeHubSpot();
    hubspot.touches["9002"] = ["email", "linkedin", "email"];
    await post(tenantId, hubspot, ada(draftId));
    hubspot.active = null;
    const already = { status: 409, body: { error: "person_already_enrolled" } };
    expect(await post(tenantId, hubspot, ada(draftId))).toEqual(already);

    await admin
      .update(outreachConfig)
      .set({ settings: settingsFor({ direct: { sequenceId: "9002", slots: SLOTS } }) })
      .where(eq(outreachConfig.tenantId, tenantId));
    expect(await post(tenantId, hubspot, ada(draftId))).toEqual(already);
    const renamed = await addDraft(tenantId, { copy: copyFor("contact-501") });
    expect(await post(tenantId, hubspot, { draftId: renamed, personKey: "contact-501" })).toEqual(
      already,
    );
    const elsewhere = await addDraft(tenantId, { companyId: "co-2" });
    expect(await post(tenantId, hubspot, ada(elsewhere), { companyId: "co-2" })).toEqual(already);
    expect(hubspot.sent).toHaveLength(1);
  });

  it.each([
    ["a server error", new HubSpotApiError(503)],
    ["a timeout answer", new HubSpotApiError(408)],
    ["no connection", new TypeError("fetch failed")],
  ])("never answers 5xx, which HubSpot would repeat by itself, after %s", async (_name, error) => {
    const { tenantId, draftId } = await seed();
    const hubspot = new FakeHubSpot();
    hubspot.refuse = error;
    const res = await post(tenantId, hubspot, ada(draftId));
    expect(res).toEqual({ status: 409, body: { error: "enrollment_result_unknown" } });
  });
});

describe("through the real app", () => {
  it("is mounted behind HubSpot's signature and tenant isolation", async () => {
    const { tenantId, draftId } = await seed({ user: null });
    const [tenant] = await admin.select().from(tenants).where(eq(tenants.id, tenantId));
    const { default: app } = await import("../../app");
    const request = (headers: Record<string, string>) =>
      app.request("/api/outreach/co-1/sequence-enrollments", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ draftId, personKey: "ada" }),
      });
    expect((await request({})).status).toBe(401);
    const res = await request({
      "x-test-portal-id": required(tenant).hubspotPortalId,
      "x-test-user-id": "77",
      "x-test-user-email": "ann@example.test",
    });
    expect(await res.json()).toEqual({ error: "app_user_not_configured" });
  });

  it("requires a signed-in HubSpot user", async () => {
    const { tenantId, draftId } = await seed();
    const hubspot = new FakeHubSpot();
    const res = await post(tenantId, hubspot, { draftId, personKey: "ada" }, { userId: null });
    expect(res.status).toBe(401);
    expect(hubspot.calls).toEqual([]);
  });
});
