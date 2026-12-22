/**
 * Puts one approved person into the HubSpot sequence for their campaign angle.
 *
 * This is the only place that starts sending. What goes out is always the copy
 * stored and approved in `outreach_drafts`, from the acting rep's own address.
 *
 * A lost answer does not tell us whether HubSpot sent, so the order matters: save
 * the attempt, check everything, save "sending", and only then call HubSpot. Each
 * save is its own short transaction. After a lost answer the record is "unknown"
 * and the contact is left alone until HubSpot itself shows what happened.
 */

import { randomUUID } from "node:crypto";
import {
  type Database,
  sql as drizzleSql,
  outreachSequenceEnrollments as enrollments,
  type OutreachSequenceEnrollment,
  outreachAngles,
  outreachConfig,
  outreachDrafts,
  tenantUsers,
  usageEvents,
} from "@hap/db";
import {
  type AngleSequence,
  hubspotSequenceSettingsSchema,
  outreachDraftCopySchema,
} from "@hap/validators";
import { and, eq, ne } from "drizzle-orm";
import {
  type EnrollInput,
  HubSpotApiError,
  type SequenceEnrollment,
  type SequenceStep,
} from "../../lib/hubspot-sequences.js";
import type { TenantScopedDatabase } from "../../lib/tenant-tx.js";
import { buildSequenceProperties, sameCopy } from "./sequence-copy.js";
import { compareSequence } from "./sequence-shape.js";

/** Longer than all HubSpot calls of one attempt together, with their time limits. */
const ATTEMPT_LIMIT = drizzleSql`interval '3 minutes'`;
const CLOCK_TOLERANCE_MS = 2 * 60_000;
/** After this long, an enrollment HubSpot does not show did not happen. */
const HUBSPOT_SHOWS_IT_WITHIN_MS = 60 * 60_000;

export type SequenceDeliveryClient = {
  isContactOnCompany(contactId: string, companyId: string): Promise<boolean>;
  getSequenceSteps(sequenceId: string, userId: string): Promise<SequenceStep[]>;
  getActiveEnrollment(contactId: string): Promise<SequenceEnrollment | null>;
  getLastSequence(contactId: string): Promise<{ sequenceId: string; enrolledAt: Date } | null>;
  saveContactFields(contactId: string, properties: Record<string, string>): Promise<void>;
  readContactFields(contactId: string, names: string[]): Promise<Record<string, string | null>>;
  enroll(input: EnrollInput): Promise<{ id: string }>;
};

export type EnrollRequest = {
  tenantId: string;
  companyId: string;
  hubspotUserId: string;
  /** The address HubSpot signed for this user. */
  signedInEmail: string | undefined;
  draftId: string;
  personKey: string;
};

/**
 * Never 5xx: HubSpot repeats a card's request by itself after a 5xx answer.
 */
type Refusal = { ok: false; status: 403 | 404 | 409 | 422 | 424; error: string; detail?: string };
export type EnrollResult =
  /** `enrollmentId` is null when the sequence had already ended when we found it. */
  { ok: true; created: boolean; enrollmentId: string | null; sequenceId: string } | Refusal;

type ApprovedSend = {
  contactId: string;
  angleKey: string;
  sequenceId: string;
  senderEmail: string;
  fields: Record<string, string>;
  slots: AngleSequence["slots"];
};

function refuse(status: Refusal["status"], error: string, detail?: string): Refusal {
  return { ok: false, status, error, ...(detail ? { detail } : {}) };
}
const resultUnknown = () => refuse(409, "enrollment_result_unknown");

export async function enrollApprovedPerson(
  /** Saves at once, apart from the request's own transaction. */
  save: TenantScopedDatabase["separately"],
  client: SequenceDeliveryClient,
  request: EnrollRequest,
): Promise<EnrollResult> {
  let claim = await save((tx) => claimAttempt(tx, request));
  if ("unclear" in claim) {
    const lost = claim.unclear;
    const outcome = await settleUnclear(client, lost);
    if ("ok" in outcome) return outcome;
    const saved = await save((tx) => finish(tx, lost, outcome.status, outcome));
    const wasThisRequest =
      lost.draftId === request.draftId &&
      lost.personKey === request.personKey &&
      lost.hubspotUserId === request.hubspotUserId;
    if (saved && outcome.status === "enrolled" && wasThisRequest) {
      const { enrollmentId } = outcome;
      return { ok: true, created: false, enrollmentId, sequenceId: lost.sequenceId };
    }
    claim = await save((tx) => claimAttempt(tx, request));
    if ("unclear" in claim) return resultUnknown();
  }
  if ("ok" in claim) return claim;

  const { attempt, send } = claim;
  const stop = async (refusal: Refusal) => {
    await save((tx) => finish(tx, attempt, "failed", { failureReason: refusal.error }));
    return refusal;
  };

  const problem =
    (await checkAndSaveCopy(client, request, send)) ??
    (await save((tx) => startSending(tx, request, attempt, send)));
  if (problem) return stop(problem);

  let enrollmentId: string;
  try {
    const { contactId, sequenceId, senderEmail } = send;
    const userId = request.hubspotUserId;
    enrollmentId = (await client.enroll({ contactId, sequenceId, senderEmail, userId })).id;
  } catch (error) {
    if (isClearRefusal(error)) return stop(enrollmentRefusal(error));
    // If this save fails too, the record stays "sending" and means the same.
    await save((tx) => finish(tx, attempt, "unknown", {})).catch(logUnsaved);
    return resultUnknown();
  }

  const recorded = await save((tx) => finish(tx, attempt, "enrolled", { enrollmentId })).catch(
    logUnsaved,
  );
  // The next try finds this enrollment in HubSpot and completes the record.
  if (!recorded) return resultUnknown();
  return { ok: true, created: true, enrollmentId, sequenceId: send.sequenceId };
}

/** HubSpot said no, so nothing was sent. A timeout or server error says nothing. */
/** HubSpot answered no, so nothing was sent. A timeout or a 5xx proves nothing. */
export function isClearRefusal(error: unknown): error is HubSpotApiError {
  return error instanceof HubSpotApiError && error.status < 500 && error.status !== 408;
}

const CANNOT_RECEIVE: [Refusal["status"], string] = [422, "contact_cannot_receive_email"];
/**
 * HubSpot's reasons for not enrolling, by the last part of its code
 * (`SequenceError.UNSUBSCRIBED`). The rep can act on these; others pass through.
 */
const ENROLLMENT_REFUSALS = new Map<string, [Refusal["status"], string]>([
  ["UNSUBSCRIBED", [422, "contact_unsubscribed"]],
  ["UNSUBSCRIBED_PERSONAL", [422, "contact_unsubscribed"]],
  ["BLOCKED_ADDRESS", CANNOT_RECEIVE],
  ["BLOCKED_DOMAIN", CANNOT_RECEIVE],
  ["BOUNCED", CANNOT_RECEIVE],
  ["RECIPIENT_PREVIOUSLY_BOUNCED_ON_PORTAL", CANNOT_RECEIVE],
  ["RECIPIENT_PREVIOUSLY_BOUNCED_GLOBALLY", CANNOT_RECEIVE],
  ["PREVIOUSLY_MARKED_AS_SPAM", CANNOT_RECEIVE],
  ["OTHER_SEND_REJECTED", CANNOT_RECEIVE],
  ["ALREADY_ENROLLED", [409, "contact_already_in_sequence"]],
  ["PUBLIC_ENROLL_NO_CONNECTED_EMAILS", [422, "sender_inbox_not_connected"]],
]);

function enrollmentRefusal(error: HubSpotApiError): Refusal {
  if (error.status === 403) return refuse(403, "hubspot_permission_missing", error.code);
  const known = ENROLLMENT_REFUSALS.get(error.code?.split(".").pop() ?? "");
  if (known) return refuse(known[0], known[1], error.code);
  return refuse(424, "hubspot_enrollment_refused", error.code ?? `HTTP ${error.status}`);
}

function logUnsaved(error: unknown): false {
  console.error("outreach.enrollment_result_not_saved", {
    errorClass: error instanceof Error ? error.constructor.name : typeof error,
  });
  return false;
}

/** Reads and validates everything that decides what is sent, to whom and from whom. */
async function loadApprovedSend(
  tx: Database,
  request: EnrollRequest,
): Promise<ApprovedSend | Refusal> {
  const { tenantId, companyId, hubspotUserId, draftId, personKey } = request;

  const [user] = await tx
    .select()
    .from(tenantUsers)
    .where(and(eq(tenantUsers.tenantId, tenantId), eq(tenantUsers.hubspotUserId, hubspotUserId)))
    .limit(1);
  if (!user) return refuse(403, "app_user_not_configured");
  if (!user.appAccessEnabled) return refuse(403, "app_access_disabled");
  const senderEmail = user.email?.trim().toLowerCase();
  if (!senderEmail) return refuse(422, "sender_email_missing");
  if (senderEmail !== request.signedInEmail?.trim().toLowerCase()) {
    return refuse(403, "sender_email_mismatch");
  }

  // Locked, so an edit or a withdrawn approval cannot slip in before the save.
  const [draft] = await tx
    .select()
    .from(outreachDrafts)
    .where(
      and(
        eq(outreachDrafts.tenantId, tenantId),
        eq(outreachDrafts.companyId, companyId),
        eq(outreachDrafts.id, draftId),
      ),
    )
    .for("update");
  if (!draft) return refuse(404, "draft_not_found");
  if (draft.status !== "approved" || !draft.approvedBy) return refuse(409, "draft_not_approved");
  const copy = outreachDraftCopySchema.safeParse(draft.copy);
  if (!copy.success) return refuse(422, "draft_copy_invalid");
  const person = Object.hasOwn(copy.data.people, personKey) ? copy.data.people[personKey] : null;
  if (!person) return refuse(404, "person_not_in_draft");

  const angleKey = draft.angleKey ?? "";
  const [angle] = await tx
    .select()
    .from(outreachAngles)
    .where(and(eq(outreachAngles.tenantId, tenantId), eq(outreachAngles.angleKey, angleKey)))
    .limit(1);
  if (!angle) return refuse(404, "angle_not_found");
  if (!angle.enabled || !angle.enabledForReps) return refuse(403, "angle_disabled");

  const [config] = await tx
    .select()
    .from(outreachConfig)
    .where(eq(outreachConfig.tenantId, tenantId))
    .limit(1);
  const settings = hubspotSequenceSettingsSchema.safeParse(
    (config?.settings as { hubspotSequences?: unknown } | undefined)?.hubspotSequences,
  );
  const sequence =
    settings.success && Object.hasOwn(settings.data.byAngle, angleKey)
      ? settings.data.byAngle[angleKey]
      : undefined;
  if (!settings.success || !sequence) return refuse(422, "sequence_not_configured");

  const { subjectProperty, byAngle } = settings.data;
  const { sequenceId, slots } = sequence;
  const written = buildSequenceProperties(person.steps, { subjectProperty, slots });
  if (!written.ok) return refuse(422, written.error, written.stepId);

  // Empty every other field the app owns: an earlier, longer angle may have filled it.
  const owned = [
    subjectProperty,
    ...Object.values(byAngle).flatMap((angleSequence) =>
      angleSequence.slots.map((s) => s.property),
    ),
  ];
  const fields = {
    ...Object.fromEntries(owned.map((name) => [name, ""])),
    ...written.properties,
  };
  return { contactId: person.contactId, angleKey, sequenceId, senderEmail, fields, slots };
}

type Claim =
  | { attempt: OutreachSequenceEnrollment; send: ApprovedSend }
  | { unclear: OutreachSequenceEnrollment }
  | Refusal;

/** Reserves the contact for this attempt, whichever company or angle asks. */
async function claimAttempt(tx: Database, request: EnrollRequest): Promise<Claim> {
  const send = await loadApprovedSend(tx, request);
  if ("ok" in send) return send;

  const { tenantId, companyId, personKey, draftId, hubspotUserId } = request;
  const { contactId, angleKey, sequenceId, senderEmail, fields } = send;
  const thisContact = and(eq(enrollments.tenantId, tenantId), eq(enrollments.contactId, contactId));

  await tx.execute(
    drizzleSql`select pg_advisory_xact_lock(hashtextextended(${`enroll:${tenantId}:${contactId}`}, 0))`,
  );
  // An attempt that outlived its limit has died. Before "sending", nothing went out.
  await tx
    .update(enrollments)
    .set({
      status: drizzleSql`case when ${enrollments.status} = 'preparing' then 'failed' else 'unknown' end`,
      failureReason: "attempt_interrupted",
      updatedAt: drizzleSql`now()`,
    })
    .where(
      and(
        thisContact,
        drizzleSql`${enrollments.status} in ('preparing', 'sending')`,
        drizzleSql`${enrollments.attemptedAt} < now() - ${ATTEMPT_LIMIT}`,
      ),
    );

  const earlier = await tx.select().from(enrollments).where(thisContact);
  if (earlier.some(({ status }) => status === "preparing" || status === "sending")) {
    return refuse(409, "enrollment_in_progress");
  }
  // Any angle: HubSpot may still be working on it, and would send whatever we write now.
  const unclear = earlier.find(({ status }) => status === "unknown");
  if (unclear) return { unclear };
  const sameAngle = earlier.find((row) => row.angleKey === angleKey);
  if (sameAngle?.status === "enrolled") return refuse(409, "person_already_enrolled");
  if (sameAngle?.status === "unresolved") return resultUnknown();

  const values = {
    companyId,
    personKey,
    draftId,
    sequenceId,
    senderEmail,
    hubspotUserId,
    fields,
    status: "preparing",
    attemptId: randomUUID(),
    attemptedAt: drizzleSql`now()`,
    hubspotEnrollmentId: null,
    failureReason: null,
    updatedAt: drizzleSql`now()`,
  };
  const [attempt] = await tx
    .insert(enrollments)
    .values({ tenantId, contactId, angleKey, ...values })
    .onConflictDoUpdate({
      target: [enrollments.tenantId, enrollments.contactId, enrollments.angleKey],
      set: values,
    })
    .returning();
  if (!attempt) throw new Error("sequence enrollment was not saved");
  return { attempt, send };
}

type Settled = {
  /** "unresolved" is final: this angle may have gone out, so it is never sent again. */
  status: "enrolled" | "failed" | "unresolved";
  enrollmentId: string | null;
  failureReason: string | null;
};

/** Asks HubSpot what became of an attempt whose answer got lost. */
async function settleUnclear(
  client: SequenceDeliveryClient,
  lost: OutreachSequenceEnrollment,
): Promise<Settled | Refusal> {
  const attemptedAt = lost.attemptedAt.getTime();
  const isSinceAttempt = (date: Date | null) =>
    date !== null && date.getTime() >= attemptedAt - CLOCK_TOLERANCE_MS;

  const active = await ask(() => client.getActiveEnrollment(lost.contactId));
  if ("ok" in active) return active;
  if (active.answer) {
    const { id, sequenceId, enrolledBy, enrolledAt } = active.answer;
    const isOurs =
      sequenceId === lost.sequenceId &&
      enrolledBy === lost.hubspotUserId &&
      isSinceAttempt(enrolledAt);
    return isOurs
      ? { status: "enrolled", enrollmentId: id, failureReason: null }
      : refuse(409, "contact_already_in_sequence", sequenceId);
  }

  const last = await ask(() => client.getLastSequence(lost.contactId));
  if ("ok" in last) return last;
  const since = last.answer && isSinceAttempt(last.answer.enrolledAt) ? last.answer : null;
  if (since?.sequenceId === lost.sequenceId) {
    return { status: "enrolled", enrollmentId: null, failureReason: null }; // ran, and has ended
  }
  if (Date.now() - attemptedAt < HUBSPOT_SHOWS_IT_WITHIN_MS) return resultUnknown();
  // HubSpot keeps only the last sequence, so a different one since then hides ours.
  return since
    ? { status: "unresolved", enrollmentId: null, failureReason: "other_sequence_since" }
    : { status: "failed", enrollmentId: null, failureReason: "never_reached_hubspot" };
}

/** Everything HubSpot can tell us before sending. Returns what is wrong, if anything. */
async function checkAndSaveCopy(
  client: SequenceDeliveryClient,
  request: EnrollRequest,
  send: ApprovedSend,
): Promise<Refusal | null> {
  const { contactId, sequenceId, fields, slots } = send;

  const onCompany = await ask(() => client.isContactOnCompany(contactId, request.companyId));
  if ("ok" in onCompany) return onCompany;
  if (!onCompany.answer) return refuse(422, "contact_not_on_company");

  const steps = await ask(() => client.getSequenceSteps(sequenceId, request.hubspotUserId));
  if ("ok" in steps) return steps;
  const differences = compareSequence(steps.answer, slots);
  if (differences.length > 0) {
    return refuse(422, "sequence_changed_in_hubspot", differences.join("; "));
  }

  const active = await ask(() => client.getActiveEnrollment(contactId));
  if ("ok" in active) return active;
  if (active.answer) return refuse(409, "contact_already_in_sequence", active.answer.sequenceId);
  // A second opinion to our own records, in case they were lost or restored.
  const last = await ask(() => client.getLastSequence(contactId));
  if ("ok" in last) return last;
  if (last.answer?.sequenceId === sequenceId) return refuse(409, "person_already_enrolled");

  const stored = await ask(async () => {
    await client.saveContactFields(contactId, fields);
    return client.readContactFields(contactId, Object.keys(fields));
  });
  if ("ok" in stored) return stored;
  const copyIsThere = Object.entries(fields).every(([name, value]) =>
    sameCopy(value, stored.answer[name]),
  );
  return copyIsThere ? null : refuse(424, "copy_not_saved");
}

/** A HubSpot call that sends nothing. */
async function ask<T>(call: () => Promise<T>): Promise<{ answer: T } | Refusal> {
  try {
    return { answer: await call() };
  } catch (error) {
    return error instanceof HubSpotApiError && error.status === 403
      ? refuse(403, "hubspot_permission_missing", error.code)
      : refuse(424, "hubspot_unavailable");
  }
}

/** Last look at the approval, then the point of no return is saved. */
async function startSending(
  tx: Database,
  request: EnrollRequest,
  attempt: OutreachSequenceEnrollment,
  checked: ApprovedSend,
): Promise<Refusal | null> {
  const current = await loadApprovedSend(tx, request);
  if ("ok" in current) return current;
  if (JSON.stringify(current) !== JSON.stringify(checked)) return refuse(409, "draft_changed");

  const started = await tx
    .update(enrollments)
    .set({ status: "sending", attemptedAt: drizzleSql`now()`, updatedAt: drizzleSql`now()` })
    .where(
      and(
        eq(enrollments.id, attempt.id),
        eq(enrollments.attemptId, attempt.attemptId),
        eq(enrollments.status, "preparing"),
      ),
    )
    .returning({ id: enrollments.id });
  return started.length === 1 ? null : refuse(409, "enrollment_in_progress");
}

/** Saves how an attempt ended. False when that is already known, or a newer one took over. */
async function finish(
  tx: Database,
  attempt: OutreachSequenceEnrollment,
  status: Settled["status"] | "unknown",
  {
    enrollmentId = null,
    failureReason = null,
  }: { enrollmentId?: string | null; failureReason?: string | null },
): Promise<boolean> {
  const saved = await tx
    .update(enrollments)
    .set({
      status,
      hubspotEnrollmentId: enrollmentId,
      failureReason,
      updatedAt: drizzleSql`now()`,
    })
    .where(
      and(
        eq(enrollments.id, attempt.id),
        eq(enrollments.attemptId, attempt.attemptId),
        ne(enrollments.status, "enrolled"),
      ),
    )
    .returning({ id: enrollments.id });
  if (saved.length === 0) return false;

  const { tenantId, hubspotUserId, companyId, contactId, sequenceId, angleKey, draftId } = attempt;
  await tx.insert(usageEvents).values({
    tenantId,
    hubspotUserId,
    actionType: "sequence_enrollment",
    entityRef: `company:${companyId}`,
    result: status,
    metadata: { contactId, sequenceId, angleKey, draftId, enrollmentId, failureReason },
  });
  return true;
}
