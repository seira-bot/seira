import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

import { cleanUpEndedClone } from "./clean-up.ts";
import { createCloneMove } from "./clone-move.ts";
import { CLONE_MOVE_FILE } from "./record.ts";

let dataDir: string, other: string;
beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), "clone-clean-up-")); other = mkdtempSync(join(tmpdir(), "clone-old-")); });
afterEach(() => { for (const dir of [dataDir, other]) rmSync(dir, { recursive: true, force: true }); });

const put = (path: string, value: unknown) => { mkdirSync(dirname(join(dataDir, path)), { recursive: true, mode: 0o700 }); writeFileSync(join(dataDir, path), typeof value === "string" ? value : JSON.stringify(value), { mode: 0o600 }); };
const read = (path: string) => JSON.parse(readFileSync(join(dataDir, path), "utf8"));
const cleaned = () => read(CLONE_MOVE_FILE).target.cleaned === true;
const lines: string[] = [];
const cleanUp = () => cleanUpEndedClone(dataDir, { log: (line) => { lines.push(line); } });

/** A server whose clone from another one was given up. */
function ended() {
  put("environment-id", "new");
  const move = createCloneMove({ dataDir, installation: "new" }), source = createCloneMove({ dataDir: other, installation: "old" });
  const { operation, source: from } = source.source.reserve(move.identity());
  move.target.stage({ operation, source: from, expiresAt: Date.now() + 60_000, busy: () => false });
  return () => { move.target.cancel(operation, source.source.cancel(operation)); };
}
const ID = "0b0f0c0e-1111-4222-8333-444455556666";
const OWN = { used: ["own"], opened: {} }, COPIED = { used: ["copied"], opened: {} };

it("removes what the clone brought, the last writes of its databases included", () => {
  const giveUp = ended();
  for (const name of ["messages.db", "messages.db-wal", "messages.db-shm", "runtime.db-wal", "workflows.db-wal", "whiteboards.db-wal", "config.json.bak.20261223-114644"]) put(name, "copied");
  put("workspaces/b/notes.md", "copied");
  put("sessions.json", "own");
  put("lost+found/x", "disk");
  expect(cleanUp(), "it cleaned a clone that still waits").toBe(false);
  giveUp();
  expect(cleanUp()).toBe(true);
  expect(readdirSync(dataDir).sort()).toEqual([CLONE_MOVE_FILE, "data-format.json", "environment-id", "lost+found", "sessions.json"].sort());
  expect(cleaned()).toBe(true);
  expect(cleanUp()).toBe(false);
});

it("takes this server's own settings back from a restore that a crash cut off", () => {
  const giveUp = ended();
  put("setup-code.json", COPIED);
  put(`.backups/safety-${ID}/data/config.json`, { signIn: { admins: ["owner@example.test"] }, profile: { name: "Mine" } });
  put(`.backups/safety-${ID}/data/setup-code.json`, OWN);
  put(`.backups/safety-${ID}/manifest.json`, { id: ID, createdAt: "2026-12-23T00:00:00.000Z", originalEntries: ["config.json", "setup-code.json"] });
  mkdirSync(join(dataDir, `.backups/${ID}/apply/data`), { recursive: true });
  put(".backups/restore-journal.json", { id: ID, phase: "applying", existing: ["config.json", "setup-code.json"], incoming: ["bots.json", "config.json", "setup-code.json"] });
  giveUp();
  lines.length = 0;
  expect(cleanUp(), lines.join()).toBe(true);
  expect(read("config.json")).toEqual({ signIn: { admins: ["owner@example.test"] } });
  expect(read("setup-code.json")).toEqual(OWN);
  expect(readdirSync(dataDir).filter((name) => name.startsWith(".backups"))).toEqual([]);
});

it("takes its own setup codes back after a whole restore, from the first of two copies", () => {
  const giveUp = ended();
  put("setup-code.json", COPIED);
  put("moved.json", { to: "copied" });
  put(".backups/safety-b/manifest.json", { createdAt: "2026-12-23T02:00:00.000Z", originalEntries: ["moved.json", "setup-code.json"] });
  put(".backups/safety-b/data/setup-code.json", COPIED);
  put(".backups/safety-a/manifest.json", { createdAt: "2026-12-23T01:00:00.000Z", originalEntries: ["setup-code.json"] });
  put(".backups/safety-a/data/setup-code.json", OWN);
  giveUp();
  expect(cleanUp()).toBe(true);
  expect(read("setup-code.json")).toEqual(OWN);
  expect(existsSync(join(dataDir, "moved.json"))).toBe(false);
});

it("remembers a setup code of its own that was used on the copy", () => {
  const giveUp = ended();
  put("setup-code.json", { used: ["copied", "mine"], opened: {} });
  put(".backups/safety-a/manifest.json", { createdAt: "2026-12-23T01:00:00.000Z", originalEntries: ["setup-code.json"] });
  put(".backups/safety-a/data/setup-code.json", { used: [], opened: { mine: 5 } });
  giveUp();
  expect(cleanUp()).toBe(true);
  expect(read("setup-code.json")).toEqual({ used: ["mine"], opened: { mine: 5 } });
});

it("goes on after a first try that failed, though a backup was made since then", () => {
  const giveUp = ended();
  put("setup-code.json", COPIED);
  put("config.json", "{");
  put(".backups/safety-a/manifest.json", { createdAt: "2026-12-23T01:00:00.000Z", originalEntries: ["setup-code.json"] });
  put(".backups/safety-a/data/setup-code.json", OWN);
  giveUp();
  expect(cleanUp()).toBe(false);
  // Someone restores a backup on the held server meanwhile, and a crash cuts that off too.
  rmSync(join(dataDir, "config.json"));
  put(`.backups/safety-${ID}/data/config.json`, { signIn: { admins: ["owner@example.test"] } });
  put(`.backups/safety-${ID}/manifest.json`, { id: ID, createdAt: "2026-12-23T03:00:00.000Z", originalEntries: ["config.json"] });
  mkdirSync(join(dataDir, `.backups/${ID}/apply/data`), { recursive: true });
  put(".backups/restore-journal.json", { id: ID, phase: "applying", existing: ["config.json"], incoming: ["config.json"] });
  put(".backups/safety-z/manifest.json", { createdAt: "2026-12-23T00:00:00.000Z", originalEntries: ["setup-code.json"] });
  put(".backups/safety-z/data/setup-code.json", COPIED);
  expect(cleanUp()).toBe(true);
  expect(read("setup-code.json")).toEqual(OWN);
  expect(read("config.json")).toEqual({ signIn: { admins: ["owner@example.test"] } });
  expect(readdirSync(dataDir).filter((name) => name.startsWith(".backups"))).toEqual([]);
});

it("keeps everything, and stays held, while a restore can't be undone", () => {
  const giveUp = ended();
  put("bots.json", "copied");
  put(".backups/restore-journal.json", "{");
  giveUp();
  expect(cleanUp()).toBe(false);
  expect(readFileSync(join(dataDir, "bots.json"), "utf8")).toBe("copied");
  expect(cleaned()).toBe(false);
  expect(createCloneMove({ dataDir, installation: "new" }).held()).toBe(true);
});
