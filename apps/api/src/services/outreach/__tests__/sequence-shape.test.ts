import { describe, expect, it } from "vitest";
import { compareSequence } from "../sequence-shape";

const slots = [
  { channel: "email" as const, property: "hap_touch_1" },
  { channel: "linkedin" as const, property: "hap_touch_2" },
  { channel: "email" as const, property: "hap_touch_3" },
];
const email = (stepOrder: number, threadEmailToStepOrder?: number) => ({
  stepOrder,
  actionType: "EMAIL",
  emailPattern: { templateId: "1", threadEmailToStepOrder },
});
const task = (stepOrder: number, taskType: string) => ({
  stepOrder,
  actionType: "TASK",
  taskPattern: { taskType },
});
const finish = { stepOrder: 3, actionType: "FINISH_ENROLLMENT" };

describe("compareSequence", () => {
  it("accepts a sequence whose touches match and whose follow-up replies in the thread", () => {
    const steps = [email(0), task(1, "LINKED_IN_MESSAGE"), email(2, 0), finish];
    expect(compareSequence(steps, slots)).toEqual([]);
  });

  it("accepts a general task as the LinkedIn touch", () => {
    expect(compareSequence([email(0), task(1, "TODO"), email(2, 0), finish], slots)).toEqual([]);
  });

  it("does not mistake a call or a manual email for the LinkedIn touch", () => {
    expect(compareSequence([email(0), task(1, "CALL"), email(2, 0), finish], slots)).toEqual([
      "touch 2 is call in HubSpot, the app expects linkedin",
    ]);
    expect(compareSequence([email(0), task(1, "EMAIL"), email(2, 0), finish], slots)).toEqual([
      "touch 2 is email task in HubSpot, the app expects linkedin",
    ]);
  });

  it("reports a missing touch, a wrong kind of touch and a follow-up outside the thread", () => {
    expect(compareSequence([email(0), email(1, 0), finish], slots)).toEqual([
      "HubSpot has 2 touches, the app expects 3",
      "touch 2 is email in HubSpot, the app expects linkedin",
    ]);
    expect(compareSequence([email(0), task(1, "TODO"), email(2), finish], slots)).toEqual([
      "touch 3 starts a new email thread instead of replying",
    ]);
  });
});
