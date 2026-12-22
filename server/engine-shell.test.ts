import { describe, expect, it } from "vitest";
import { engineShellRunsHere } from "./engine-shell.ts";

const codex = (config?: unknown) => ({ driverKind: "codex", defaultCli: "codex", config });

describe("engineShellRunsHere", () => {
  it("is true for the engine's own CLI, by name or by path", () => {
    for (const config of [undefined, {}, { cli: "" }, { cli: "codex" }, { cli: "/opt/codex/bin/codex" }, { cli: '"C:\\Program Files\\codex\\codex.exe"' }, { cli: "C:\\npm\\codex.cmd" }]) {
      expect(engineShellRunsHere(codex(config)), JSON.stringify(config)).toBe(true);
    }
  });

  it("is false for a command that can start the engine on another machine", () => {
    for (const cli of ["ssh build-host codex", "docker exec box codex", "wsl", "ssh", "/home/someone/bin/codex-remote", "codex-ssh.sh", "C:\\tools\\codex-wsl.cmd", 7]) {
      expect(engineShellRunsHere(codex({ cli })), String(cli)).toBe(false);
    }
  });

  it("is false for an engine with no CLI of its own, or one that can run commands elsewhere", () => {
    expect(engineShellRunsHere({ driverKind: "openai-compat", defaultCli: undefined })).toBe(false);
    expect(engineShellRunsHere({ driverKind: "customAcp", defaultCli: "", config: { cli: "agent" } })).toBe(false);
    expect(engineShellRunsHere({ driverKind: "hermesAgent", defaultCli: "hermes" })).toBe(false);
  });

  it("is false where the tools were narrowed, which can leave the shell out", () => {
    expect(engineShellRunsHere(codex(), { deny: ["native:bash"] })).toBe(false);
    expect(engineShellRunsHere(codex(), { deny: ["mcp:browser:*"] })).toBe(true);
    const claude = (config: unknown) => ({ driverKind: "claudeAgent", defaultCli: "claude", config });
    expect(engineShellRunsHere(claude({ tools: ["Read"] }))).toBe(false);
    expect(engineShellRunsHere(claude({ disallowedTools: ["Bash"] }))).toBe(false);
  });
});
