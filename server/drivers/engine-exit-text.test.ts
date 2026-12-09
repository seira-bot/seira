import { describe, expect, it } from "vitest";

import { ENGINE_STDERR_SHOWN, engineExitMessage, engineStderrTail } from "./engine-exit-text.ts";

const MODULE_NOT_FOUND = [
  "node:internal/modules/cjs/loader:1228",
  "  throw err;",
  "  ^",
  "",
  "Error: Cannot find module '/opt/seira/dist-server/bot-box/box-bridge.js'",
  "    at Module._resolveFilename (node:internal/modules/cjs/loader:1225:15)",
  ...Array.from({ length: 8 }, (_, index) => `    at Module._load (node:internal/modules/cjs/loader:${1000 + index}:12)`),
  "  code: 'MODULE_NOT_FOUND',",
  "  requireStack: []",
  "}",
  "",
  "Node.js v22.12.0",
].join("\n");

describe("engineExitMessage", () => {
  it("names the cause of an early exit that the old 300-character cut hid", () => {
    expect(MODULE_NOT_FOUND.length).toBeGreaterThan(300);
    expect(MODULE_NOT_FOUND.trim().slice(-300)).not.toContain("box-bridge.js");
    const message = engineExitMessage("claude", 1, MODULE_NOT_FOUND);
    expect(message.startsWith("claude exited 1 before result: ")).toBe(true);
    expect(message).toContain("Cannot find module '/opt/seira/dist-server/bot-box/box-bridge.js'");
    expect(message).toContain("MODULE_NOT_FOUND");
  });

  it("keeps only the tail, at the limit", () => {
    const long = `${"x".repeat(ENGINE_STDERR_SHOWN * 2)}END`;
    const tail = engineStderrTail(long);
    expect(tail).toHaveLength(ENGINE_STDERR_SHOWN);
    expect(tail.endsWith("END")).toBe(true);
    expect(engineStderrTail(long, 300)).toHaveLength(300);
  });

  it("masks a key before it cuts, so a key at the cut is not shown in part", () => {
    const key = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEF";
    const stderr = `${key}${"y".repeat(ENGINE_STDERR_SHOWN - 10)}`;
    const message = engineExitMessage("claude", 1, `auth failed with ${stderr}`);
    expect(message).not.toContain("sk-ant-");
    expect(message).not.toContain("abcdefghijkl");
    const inside = engineExitMessage("claude", 2, `token=ghp_${"A".repeat(36)} and Bearer abcdefghijklmnopqrstuvwxyz\nboom`);
    expect(inside).not.toContain("ghp_AAAA");
    expect(inside).not.toContain("abcdefghijklmnopqrstuvwxyz");
    expect(inside).toContain("boom");
  });

  it("writes no colon when stderr is empty, and shows a null exit code", () => {
    expect(engineExitMessage("claude", null, "")).toBe("claude exited null before result");
    expect(engineExitMessage("claude", 1, " \n ")).toBe("claude exited 1 before result");
  });
});
