import { Button, LoadingButton } from "@hubspot/ui-extensions";
import { createRenderer } from "@hubspot/ui-extensions/testing";
import { describe, expect, it, vi } from "vitest";
import { PeopleProspectingAction } from "../account-actions";
import { collectAllText } from "./test-utils";

describe("PeopleProspectingAction", () => {
  it("previews candidates at zero credits and accepts returned candidate ids", async () => {
    const api = {
      previewPeople: vi.fn(async () => ({
        runId: "run-1",
        companyId: "co-1",
        projectedCredits: { min: 0, max: 20 },
        blockers: {},
        candidates: [
          {
            id: "cand-1",
            provider: "apollo",
            firstName: "Ada",
            lastName: "Buyer",
            title: "VP Revenue",
          },
        ],
      })),
      acceptPeople: vi.fn(async () => ({
        runId: "run-1",
        companyId: "co-1",
        acceptedCount: 1,
        debitedCredits: 4,
        balanceAfter: 96,
      })),
    };
    const renderer = createRenderer("crm.record.tab");
    renderer.render(<PeopleProspectingAction companyId="co-1" api={api} />);

    renderer.find(LoadingButton).trigger("onClick");

    await renderer.waitFor(() => {
      const text = collectAllText(renderer.getRootNode());
      expect(text).toContain("Ada Buyer");
      expect(text).toContain("Up to 20 credits");
    });

    const acceptButton = renderer
      .findAll(Button)
      .find((button) => collectAllText(button).includes("Accept shown people"));
    if (!acceptButton) throw new Error("accept button not found");
    acceptButton.trigger("onClick");

    await renderer.waitFor(() => {
      expect(api.acceptPeople).toHaveBeenCalledWith("co-1", {
        runId: "run-1",
        candidateIds: ["cand-1"],
      });
    });
    expect(api.previewPeople).toHaveBeenCalledWith("co-1", {
      sourceMode: "apollo_harvest",
      maxContacts: 5,
      filters: { titles: ["VP Revenue", "Head of Sales", "RevOps"] },
    });
  });
});
