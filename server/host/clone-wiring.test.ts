import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

import type { HostRunner } from "../server-update.ts";
import { cloneProblem, cloneSides, type CloneWiringDeps, occupied } from "./clone-wiring.ts";

let dataDir: string;
beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), "clone-wiring-")); });
afterEach(() => { rmSync(dataDir, { recursive: true, force: true }); });

const runner = (more: Partial<HostRunner> = {}): HostRunner => ({ layout: "installer", dir: "/opt/seira", held: false, release: true, ops: true, ...more });
const problem = (more: Partial<Parameters<typeof cloneProblem>[0]> = {}) => cloneProblem({ platform: "linux", runner: () => null, version: "1.2.3", dataDir, moved: () => false, ...more });

it("says early and plainly why a server can't take part", () => {
  expect(problem()).toBeNull();
  expect(problem({ platform: "win32" })).toContain("Windows");
  expect(problem({ moved: () => true })).toContain("moved to another place");
  expect(problem({ runner: () => runner() })).toMatch(/helper.*too old.*cd \/opt\/seira/u);
  expect(problem({ runner: () => runner({ layout: "service", unit: "seira" }) })).toContain("service-update-runner.sh --install");
  expect(problem({ runner: () => runner({ clone: true }) })).toBeNull();
});

it("names the run whose server isn't known, and none that has settled", () => {
  const run = (tag: string, file?: [string, string]) => { mkdirSync(join(dataDir, "engine-runs", tag), { recursive: true }); if (file) writeFileSync(join(dataDir, "engine-runs", tag, file[0]), file[1]); };
  run("a".repeat(32), ["clean", ""]);
  run("b".repeat(32), ["stopped", ""]);
  run("c".repeat(32), ["server.json", JSON.stringify({ pid: 12 })]);
  expect(problem()).toBeNull();
  run("d".repeat(32), ["server.json", ""]);
  expect(problem()).toContain(`engine-runs/${"d".repeat(32)}`);
});

it("takes a server for empty only while nobody used it", () => {
  const first = { id: "b", threadId: "t", defaultBot: {} };
  const state = { bots: [first] as unknown[], groups: [] as unknown[], tasks: [1], messages: [{ role: "bot" }], automations: 0 };
  const store = { get bots() { return state.bots; }, get groups() { return state.groups; }, tasks: () => state.tasks, messagesFor: () => state.messages } as unknown as CloneWiringDeps["store"];
  const full = (change: Partial<typeof state> = {}) => {
    const before = { ...state };
    Object.assign(state, change);
    try { return occupied({ dataDir, store, automations: () => state.automations }); } finally { Object.assign(state, before); }
  };
  mkdirSync(join(dataDir, "attachments"));
  mkdirSync(join(dataDir, "usage"));
  for (const file of ["bots.json", "usage/2026-12.jsonl", "sessions.json"]) writeFileSync(join(dataDir, file), "x");
  expect(full()).toBe(false);
  expect(full({ bots: [first, { id: "c" }] })).toBe(true);
  expect(full({ bots: [{ ...first, defaultBot: undefined }] })).toBe(true);
  expect(full({ groups: [{}] })).toBe(true);
  expect(full({ tasks: [1, 2] })).toBe(true);
  expect(full({ messages: [{ role: "user" }] })).toBe(true);
  expect(full({ automations: 1 })).toBe(true);
  writeFileSync(join(dataDir, "attachments", "photo.png"), "x");
  expect(full()).toBe(true);
});

it("offers neither side where the server isn't the person's own", () => {
  expect(cloneSides({ selfHosted: false } as CloneWiringDeps)).toEqual({ source: null, target: null });
});
