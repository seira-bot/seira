import { describe, expect, it } from "vitest";

import { claudeOwnConfigPlan } from "./claude-own-config.ts";

const all = () => true;

describe("claudeOwnConfigPlan", () => {
  it("keeps this computer's setup out of a guest's turn even when the owner inherits it", () => {
    const plan = claudeOwnConfigPlan({ guest: true, inherits: true, mcpFromUserConfig: true, userSkillsDir: "/skills" }, all);
    expect(plan).toEqual({ isolated: true, args: ["--strict-mcp-config", "--setting-sources", "project"], refused: false });
  });

  it("refuses a guest's turn when the CLI cannot close either source", () => {
    expect(claudeOwnConfigPlan({ guest: true, inherits: false }, (flag) => flag !== "--setting-sources").refused).toBe(true);
    expect(claudeOwnConfigPlan({ guest: true, inherits: false }, (flag) => flag !== "--strict-mcp-config").refused).toBe(true);
  });

  it("leaves an owner's turn as it was", () => {
    expect(claudeOwnConfigPlan({ guest: false, inherits: true }, all)).toEqual({ isolated: false, args: [], refused: false });
    expect(claudeOwnConfigPlan({ guest: false, inherits: false, mcpFromUserConfig: true, userSkillsDir: "/skills" }, all).args)
      .toEqual(["--setting-sources", "project", "--add-dir", "/skills"]);
    expect(claudeOwnConfigPlan({ guest: false, inherits: false }, () => false)).toEqual({ isolated: true, args: [], refused: false });
  });
});
