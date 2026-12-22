import type { AngleSequence, OutreachStep } from "@hap/validators";

export type SequenceCopyError =
  | "copy_does_not_match_sequence"
  | "subject_missing"
  | "follow_up_has_subject"
  | "linkedin_step_has_subject"
  | "unfilled_placeholder";

export type SequenceCopyResult =
  | { ok: true; properties: Record<string, string> }
  | { ok: false; error: SequenceCopyError; stepId?: string };

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };

/** Approved copy is plain text; a blank line starts a new paragraph. */
export function toSequenceHtml(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph.length > 0)
    .map((paragraph) => paragraph.replace(/[&<>"]/g, (char) => ESCAPES[char] ?? char))
    .map((paragraph) => `<p>${paragraph.replace(/\n/g, "<br>")}</p>`)
    .join("");
}

/** The lines a reader sees: block tags and line breaks separate them. */
function visibleLines(html: string): string[] {
  return html
    .replace(/\s+/g, " ")
    .replace(/<\/?(?:p|div|br|ul|ol|li|h[1-6])\b[^>]*>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .split("\n")
    .map((line) =>
      line
        .replace(/&nbsp;/g, " ")
        .replace(/&quot;/g, '"')
        .replace(/&#39;|&apos;/g, "'")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&amp;/g, "&")
        .replace(/\s+/g, " ")
        .trim(),
    )
    .filter((line) => line.length > 0);
}

/** True when HubSpot stored the same lines, whatever it did to the markup. */
export function sameCopy(expected: string, stored: string | null | undefined): boolean {
  const a = visibleLines(expected);
  const b = visibleLines(stored ?? "");
  return a.length === b.length && a.every((line, i) => line === b[i]);
}

/**
 * Maps one person's approved steps onto the contact fields a HubSpot sequence
 * reads. The steps must match the sequence one to one.
 */
export function buildSequenceProperties(
  steps: OutreachStep[],
  plan: { subjectProperty: string; slots: AngleSequence["slots"] },
): SequenceCopyResult {
  const matches =
    steps.length === plan.slots.length &&
    steps.every((step, i) => step.channel === plan.slots[i]?.channel);
  if (!matches) return { ok: false, error: "copy_does_not_match_sequence" };

  const firstEmail = steps.find((step) => step.channel === "email");
  const properties: Record<string, string> = {};

  for (const [i, step] of steps.entries()) {
    const slot = plan.slots[i];
    if (!slot) return { ok: false, error: "copy_does_not_match_sequence" };
    const subject = step.subject?.replace(/\s+/g, " ").trim() ?? "";

    if (/\{\{|\}\}/.test(`${subject}\n${step.body}`)) {
      return { ok: false, error: "unfilled_placeholder", stepId: step.id };
    }
    if (step === firstEmail) {
      if (!subject) return { ok: false, error: "subject_missing", stepId: step.id };
      properties[plan.subjectProperty] = subject;
    } else if (subject) {
      const error =
        step.channel === "linkedin" ? "linkedin_step_has_subject" : "follow_up_has_subject";
      return { ok: false, error, stepId: step.id };
    }
    properties[slot.property] = toSequenceHtml(step.body);
  }
  return { ok: true, properties };
}
