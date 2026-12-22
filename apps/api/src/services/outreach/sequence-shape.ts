import type { AngleSequence } from "@hap/validators";
import type { SequenceStep } from "../../lib/hubspot-sequences.js";

/** HubSpot has LinkedIn tasks; a general to-do is the other way to carry one. */
const LINKEDIN_TASKS = ["LINKED_IN_CONNECT", "LINKED_IN_MESSAGE", "TODO"];

function channelOf(step: SequenceStep): string {
  if (step.actionType === "EMAIL") return "email";
  const taskType = step.taskPattern?.taskType ?? step.actionType;
  if (LINKEDIN_TASKS.includes(taskType)) return "linkedin";
  return taskType === "EMAIL" ? "email task" : taskType.toLowerCase();
}

/** Differences between the sequence in HubSpot and the touches the app will fill. */
export function compareSequence(steps: SequenceStep[], slots: AngleSequence["slots"]): string[] {
  const touches = steps
    .filter((step) => step.actionType !== "FINISH_ENROLLMENT")
    .sort((a, b) => a.stepOrder - b.stepOrder);
  const problems: string[] = [];
  if (touches.length !== slots.length) {
    problems.push(`HubSpot has ${touches.length} touches, the app expects ${slots.length}`);
  }
  let emailSeen = false;
  for (const [i, touch] of touches.slice(0, slots.length).entries()) {
    const channel = channelOf(touch);
    const expected = slots[i]?.channel;
    if (channel !== expected) {
      problems.push(`touch ${i + 1} is ${channel} in HubSpot, the app expects ${expected}`);
    } else if (channel === "email") {
      if (emailSeen && typeof touch.emailPattern?.threadEmailToStepOrder !== "number") {
        problems.push(`touch ${i + 1} starts a new email thread instead of replying`);
      }
      emailSeen = true;
    }
  }
  return problems;
}
