/**
 * Checks, against a real HubSpot account, the route the app uses to send:
 * approved copy in contact fields, read by a sequence's templates.
 *
 *   (default)        read only: is the sequence shaped the way the app expects?
 *   --create-fields  creates the app's own `hap_` contact fields that are missing
 *   --enroll         enrolls ONE contact with sample copy; HubSpot then sends it
 *
 * The fields default to hap_email_subject and hap_touch_1, 2, ...; pass
 * --subject-field and --touch-fields when the app is set up with other names.
 * Needs HUBSPOT_ACCESS_TOKEN. Runs the same code as the app for copy and calls.
 */

import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { AngleSequence, OutreachStep } from "@hap/validators";
import { type AuthedFetch, HubSpotSequenceApi } from "../apps/api/src/lib/hubspot-sequences";
import {
  isClearRefusal,
  type SequenceDeliveryClient,
} from "../apps/api/src/services/outreach/enroll";
import { buildSequenceProperties, sameCopy } from "../apps/api/src/services/outreach/sequence-copy";
import { compareSequence } from "../apps/api/src/services/outreach/sequence-shape";
import { ownedContactPropertySchema } from "../packages/validators/src/outreach";

const ROOT = "https://api.hubapi.com";
const CONTACT_FIELDS = `${ROOT}/crm/properties/2026-09/contacts`;
const GROUP = { name: "hap_outreach", label: "Account plan outreach" };

type Slots = AngleSequence["slots"];
type Plan = { subjectProperty: string; slots: Slots };

export function fieldDefinitions(plan: Plan) {
  return [
    { name: plan.subjectProperty, label: "Account plan: email subject", fieldType: "text" },
    ...plan.slots.map((slot, i) => ({
      name: slot.property,
      label: `Account plan: touch ${i + 1}`,
      fieldType: "html",
    })),
  ].map((field) => ({ ...field, type: "string", groupName: GROUP.name }));
}

/** A touch in a plain-text field would show its HTML tags to the reader. */
export async function fieldProblems(
  fetchImpl: (url: string, init: RequestInit) => Promise<Response>,
  plan: Plan,
): Promise<string[]> {
  const problems: string[] = [];
  for (const { name, fieldType } of fieldDefinitions(plan)) {
    const res = await fetchImpl(`${CONTACT_FIELDS}/${name}`, { method: "GET" });
    if (res.status === 404) {
      problems.push(`contact field ${name} does not exist yet`);
      continue;
    }
    if (!res.ok) throw new Error(`hubspot: ${res.status} reading ${name}`);
    const found = (await res.json()) as { fieldType?: string };
    if (found.fieldType !== fieldType) {
      problems.push(`contact field ${name} is ${found.fieldType}, it must be ${fieldType}`);
    }
  }
  return problems;
}

async function ensure(fetchImpl: AuthedFetch, collection: string, item: { name: string }) {
  const found = await fetchImpl(`${collection}/${item.name}`, { method: "GET" });
  if (found.ok) return false;
  if (found.status !== 404) throw new Error(`hubspot: ${found.status} reading ${item.name}`);
  const created = await fetchImpl(collection, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(item),
  });
  if (!created.ok) throw new Error(`hubspot: ${created.status} creating ${item.name}`);
  return true;
}

export async function createMissingFields(fetchImpl: AuthedFetch, plan: Plan): Promise<string[]> {
  await ensure(fetchImpl, `${CONTACT_FIELDS}/groups`, GROUP);
  const created: string[] = [];
  for (const field of fieldDefinitions(plan)) {
    if (await ensure(fetchImpl, CONTACT_FIELDS, field)) created.push(field.name);
  }
  return created;
}

export function parseCheckArgs(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: {
      "create-fields": { type: "boolean" },
      enroll: { type: "boolean" },
      sequence: { type: "string" },
      user: { type: "string" },
      contact: { type: "string" },
      sender: { type: "string" },
      touches: { type: "string", default: "email,email" },
      "subject-field": { type: "string", default: "hap_email_subject" },
      "touch-fields": { type: "string" },
    },
  });
  if (values["create-fields"] && values.enroll) {
    throw new Error("choose one of --create-fields and --enroll");
  }
  const mode = values.enroll ? "enroll" : values["create-fields"] ? "create-fields" : "check";
  const required = {
    check: ["sequence", "user"],
    "create-fields": [],
    enroll: ["sequence", "user", "contact", "sender"],
  }[mode] as Array<"sequence" | "user" | "contact" | "sender">;
  for (const name of required) if (!values[name]) throw new Error(`missing --${name}`);

  const channels = values.touches.split(",");
  const touchFields =
    values["touch-fields"]?.split(",") ?? channels.map((_, i) => `hap_touch_${i + 1}`);
  if (touchFields.length !== channels.length) {
    throw new Error(
      `--touch-fields names ${touchFields.length} fields for ${channels.length} touches`,
    );
  }
  const subjectProperty = values["subject-field"];
  const names = [subjectProperty, ...touchFields];
  for (const name of names) {
    if (!ownedContactPropertySchema.safeParse(name).success) {
      throw new Error(`contact field ${name} must be hap_ and lowercase letters, digits or _`);
    }
  }
  if (new Set(names).size !== names.length) {
    throw new Error("every touch needs its own contact field");
  }
  const slots = channels.map((channel, i) => {
    if (channel !== "email" && channel !== "linkedin") throw new Error(`unknown touch ${channel}`);
    return { channel, property: touchFields[i] } as Slots[number];
  });
  return {
    mode,
    sequenceId: values.sequence ?? "",
    userId: values.user ?? "",
    contactId: values.contact ?? "",
    senderEmail: values.sender ?? "",
    plan: { subjectProperty, slots },
  };
}

/** Covers what could break on the way: paragraphs, a line break, symbols and accents. */
function sampleSteps(slots: Slots): OutreachStep[] {
  const firstEmail = slots.findIndex((slot) => slot.channel === "email");
  return slots.map((slot, i) => ({
    id: `sample-${i + 1}`,
    channel: slot.channel,
    ...(i === firstEmail ? { subject: "Account plan test: please ignore" } : {}),
    body: [
      "Hi,",
      `This is touch ${i + 1} of ${slots.length} from the account planning app test.`,
      "This paragraph has a line break here,\nand symbols: R&D, <10%, “quotes”, Łódź.",
      "If you see four separate paragraphs, formatting works.",
    ].join("\n\n"),
  }));
}

type SampleTarget = {
  contactId: string;
  sequenceId: string;
  senderEmail: string;
  userId: string;
  plan: Plan;
};

/** Sends the sample to one contact, once. Returns HubSpot's enrollment id. */
export async function enrollSample(
  api: SequenceDeliveryClient,
  { contactId, sequenceId, senderEmail, userId, plan }: SampleTarget,
  log: (line: string) => void = console.log,
): Promise<string> {
  const active = await api.getActiveEnrollment(contactId);
  if (active) throw new Error(`contact is already in sequence ${active.sequenceId}`);
  // HubSpot only shows a running enrollment; one that has ended would send again.
  const last = await api.getLastSequence(contactId);
  if (last?.sequenceId === sequenceId) {
    throw new Error(`contact already went through sequence ${sequenceId}; use another contact`);
  }
  const copy = buildSequenceProperties(sampleSteps(plan.slots), plan);
  if (!copy.ok) throw new Error(copy.error);
  await api.saveContactFields(contactId, copy.properties);
  const stored = await api.readContactFields(contactId, Object.keys(copy.properties));
  for (const [name, value] of Object.entries(copy.properties)) {
    if (!sameCopy(value, stored[name])) throw new Error(`HubSpot did not keep ${name}`);
  }
  log("copy saved and read back");
  try {
    return (await api.enroll({ contactId, sequenceId, senderEmail, userId })).id;
  } catch (error) {
    // Only a clear no means nothing will be sent; after a lost answer the copy must stay.
    if (isClearRefusal(error)) {
      const empty = Object.fromEntries(Object.keys(copy.properties).map((name) => [name, ""]));
      await api.saveContactFields(contactId, empty);
      log("enrollment refused; sample copy removed from the contact");
    }
    throw error;
  }
}

export async function main(argv: string[]): Promise<void> {
  const { mode, plan, sequenceId, userId, contactId, senderEmail } = parseCheckArgs(argv);
  const token = process.env.HUBSPOT_ACCESS_TOKEN;
  if (!token) throw new Error("HUBSPOT_ACCESS_TOKEN is not set");
  const authedFetch: AuthedFetch = (url, init) => {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${token}`);
    return fetch(url, { ...init, headers, signal: AbortSignal.timeout(20_000) });
  };

  if (mode === "create-fields") {
    const created = await createMissingFields(authedFetch, plan);
    console.log(created.length ? `created: ${created.join(", ")}` : "all fields already exist");
    return;
  }

  const api = new HubSpotSequenceApi(authedFetch);
  const problems = [
    ...compareSequence(await api.getSequenceSteps(sequenceId, userId), plan.slots),
    ...(await fieldProblems(authedFetch, plan)),
  ];
  console.log(`sequence ${sequenceId}: ${problems.length ? "not ready" : "ready"}`);
  for (const problem of problems) console.log(`- ${problem}`);
  if (problems.length) {
    process.exitCode = 1;
    return;
  }
  if (mode === "check") return;

  const enrollmentId = await enrollSample(api, {
    contactId,
    sequenceId,
    senderEmail,
    userId,
    plan,
  });
  console.log(`enrolled: ${enrollmentId}`);

  // The app settles a lost answer with these two, so see how soon HubSpot shows them.
  const startedAt = Date.now();
  const seen = { active: false, last: false };
  while (Date.now() - startedAt < 50_000 && !(seen.active && seen.last)) {
    await new Promise((done) => setTimeout(done, 2_000));
    const seconds = Math.round((Date.now() - startedAt) / 1000);
    if (!seen.active && (await api.getActiveEnrollment(contactId))) {
      seen.active = true;
      console.log(`active enrollment visible after ${seconds} s`);
    }
    if (!seen.last && (await api.getLastSequence(contactId))?.sequenceId === sequenceId) {
      seen.last = true;
      console.log(`last sequence on the contact visible after ${seconds} s`);
    }
  }
  if (!seen.active || !seen.last) console.log("not visible within 50 s:", seen);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
