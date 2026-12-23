import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

import { createServerLifecycle } from "../server-lifecycle.ts";
import type { HostRunner } from "../server-update.ts";
import { cloneProblem, cloneSides, type CloneWiringDeps, type UpdatesFrom } from "./clone-wiring.ts";

let dataDir: string;
beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), "clone-wiring-")); });
afterEach(() => { rmSync(dataDir, { recursive: true, force: true }); });

const runner = (more: Partial<HostRunner> = {}): HostRunner => ({ layout: "installer", dir: "/opt/seira", held: false, release: true, ops: true, ...more });
const updates = (runner: HostRunner | null, more: Partial<UpdatesFrom> = {}): UpdatesFrom => ({ install: runner?.layout === "service" ? "npm" : "docker", runner, expected: false, ...(runner ? {} : { install: "git" as const }), ...more });
const problem = (more: Partial<Parameters<typeof cloneProblem>[0]> = {}) => cloneProblem({ platform: "linux", updates: () => updates(null), version: "1.2.3", dataDir, moved: () => false, ...more });

it("says early and plainly why a server can't take part", () => {
  expect(problem()).toBeNull();
  expect(problem({ platform: "win32" })).toContain("Windows");
  expect(problem({ moved: () => true })).toContain("moved to another place");
  expect(problem({ updates: () => updates(runner()) })).toMatch(/helper.*too old.*cd \/opt\/seira/u);
  expect(problem({ updates: () => updates(runner({ layout: "service", unit: "seira" })) })).toContain("service-update-runner.sh --install");
  expect(problem({ updates: () => updates(runner({ clone: true })) })).toBeNull();
});

it("takes part only where it knows what a failed update puts back", () => {
  const without = (install: UpdatesFrom["install"], expected = false) => problem({ updates: () => updates(null, { install, expected }) });
  expect(without("docker")).toContain("sudo ./update-runner.sh --install");
  expect(without("podman-service")).toContain("can't be cloned yet");
  expect(without("npm", true)).toContain("service-update-runner.sh --install");
  for (const install of ["npm", "git", "podman", "unknown"] as const) expect(without(install)).toBeNull();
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

it("runs while an ended clone holds the server, and not while an update hides behind that hold", async () => {
  const state = { held: true, updating: false };
  const lifecycle = createServerLifecycle({ moving: () => true, updating: () => state.updating });
  const { target } = cloneSides({
    selfHosted: true, platform: "linux", dataDir, version: "1.2.3", moved: () => false, updates: () => ({ install: "git", runner: null, expected: false }), lifecycle, restart: () => {},
    move: { held: () => state.held, identity: () => ({ installation: "new", key: "k" }), target: { current: () => ({ state: "staged", operation: "o", source: { installation: "old", key: "k" }, expiresAt: Date.now() + 60_000 }), staged: () => "staged" } },
    sessions: { spendCode: () => ({ ok: true, scopes: ["admin"] }) },
  } as unknown as CloneWiringDeps);
  const { grant } = target!.open("code", "x");
  const stage = () => target!.stage(grant, "o", { installation: "old", key: "k" });
  expect(await stage()).toBe("staged");
  state.updating = true;
  await expect(stage()).rejects.toThrow("updating");
  Object.assign(state, { updating: false, held: false });
  await expect(stage()).rejects.toThrow("being moved");
});

it("offers neither side where the server isn't the person's own", () => {
  expect(cloneSides({ selfHosted: false } as CloneWiringDeps)).toEqual({ source: null, target: null, copy: null });
});
