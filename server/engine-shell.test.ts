import { describe, expect, it } from "vitest";
import { engineShellRunsHere } from "./engine-shell.ts";

describe("engineShellRunsHere", () => {
  it("is true for a CLI engine Seira starts here itself", () => {
    expect(engineShellRunsHere("codex", undefined)).toBe(true);
    expect(engineShellRunsHere("claudeAgent", { cli: "claude" })).toBe(true);
    expect(engineShellRunsHere("codex", { cli: "/opt/codex/bin/codex" }, "linux")).toBe(true);
    expect(engineShellRunsHere("codex", { cli: '"C:\\Program Files\\codex\\codex.exe"' }, "win32")).toBe(true);
  });

  it("is false for an engine with no shell, or one a custom command can start on another machine", () => {
    expect(engineShellRunsHere("openai-compat", {})).toBe(false);
    expect(engineShellRunsHere("customAcp", { cli: "agent" })).toBe(false);
    for (const cli of ["ssh build-host codex", "docker exec box codex", "wsl", 7]) expect(engineShellRunsHere("codex", { cli }, "win32"), String(cli)).toBe(false);
  });
});
