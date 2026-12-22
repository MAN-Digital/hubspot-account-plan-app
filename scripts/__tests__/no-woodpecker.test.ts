import { execFileSync, spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

describe("HubSpot is the only place outreach is sent from", () => {
  it("has no Woodpecker left in shipped code", () => {
    const root = resolve(import.meta.dirname, "../..");
    const files = execFileSync(
      "git",
      ["ls-files", "-co", "--exclude-standard", "apps", "packages", "scripts"],
      { cwd: root, encoding: "utf8" },
    )
      .split("\n")
      // Migrations are history, and tests assert the removal.
      .filter((file) => file && !file.includes("__tests__") && !file.includes("/drizzle/"));
    expect(files.length).toBeGreaterThan(50);
    const grep = spawnSync("grep", ["-lis", "woodpecker", ...files], {
      cwd: root,
      encoding: "utf8",
    });
    expect(grep.stdout.trim()).toBe("");
    expect(grep.status).toBe(1); // grep's "no match"; anything else means it did not run
  });
});
