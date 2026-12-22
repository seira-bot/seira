import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { instanceHome } from "./instance-home.ts";

const data = resolve("/srv/seira-data"), providers = join(data, "providers");

describe("instanceHome", () => {
  it("is the folder Seira makes for this instance", () => {
    for (const [id, path] of [
      ["claude-1", join(providers, "claude-1")],
      ["company.a.anthropic", join(providers, "company", "company.a.anthropic", "claude")],
      ["company.a.openai", join(providers, "company", "company.a.openai", "codex")],
      ["codex", join(providers, "hosted", "codex")],
    ] as const) expect(instanceHome(id, path, data)).toBe(path);
  });

  it("takes no instance id that is a path", () => {
    const hash = "a".repeat(64);
    expect(instanceHome(`chatgpt-plan/${hash}/codex`, join(providers, "chatgpt-plan", hash, "codex"), data)).toBeUndefined();
  });

  it("is never another instance's folder, a parent, or a folder the person chose", () => {
    for (const path of [undefined, "", providers, data, join(providers, "claude-2"), join(providers, "claude-1", "sub"), join(providers, "company", "claude-2", "claude"), "/home/someone/.claude"]) {
      expect(instanceHome("claude-1", path, data), String(path)).toBeUndefined();
    }
  });
});
