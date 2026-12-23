import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { createRemoteOnly, remoteOnlyApplies, remoteOnlyAvailable, withRemoteOnlyActive } from "./remote-only.mjs";

const VPS = { id: "vps", kind: "remote", name: "Office", origin: "https://bots.example.test" };
const HOME = { id: "home", kind: "remote", name: "My Cloud", origin: "https://home.example.test", home: true };
const TEAM = { id: "team", kind: "remote", name: "Acme", origin: "https://team.example.test", team: { id: "t1", role: "member" } };
const state = (activeId, ...environments) => ({ activeId, environments });

test("remote-only needs a server saved by hand: My Cloud, a team and a workspace of this computer do not count", () => {
  assert.equal(remoteOnlyAvailable(state("local")), false);
  assert.equal(remoteOnlyAvailable(state("local", HOME, TEAM, { id: "lab", kind: "local", name: "Lab", dataDir: "/data/lab" })), false);
  assert.equal(remoteOnlyAvailable(state("local", HOME, VPS)), true);
});

test("switched on with no saved server, remote-only hides nothing", () => {
  assert.equal(remoteOnlyApplies(true, state("local")), false);
  assert.equal(remoteOnlyApplies(true, state("local", HOME)), false);
  assert.equal(remoteOnlyApplies(false, state("local", VPS)), false);
  assert.equal(remoteOnlyApplies(true, state("local", VPS)), true);
});

test("a window on This computer moves to the saved server; any other place stays", () => {
  const onLocal = state("local", HOME, VPS);
  assert.equal(withRemoteOnlyActive(onLocal, true).activeId, "vps");
  assert.equal(withRemoteOnlyActive(onLocal, false), onLocal, "off: the same state");
  assert.equal(withRemoteOnlyActive(state("local", HOME), true).activeId, "local", "no saved server: stays on This computer");
  const onHome = state("home", HOME, VPS);
  assert.equal(withRemoteOnlyActive(onHome, true), onHome, "another place is already shown");
});

test("a named workspace of This computer is part of This computer: the window moves off it to the saved server", () => {
  const LAB = { id: "lab", kind: "local", name: "Lab", dataDir: "/data/lab" };
  const onLab = state("lab", LAB, VPS);
  assert.equal(withRemoteOnlyActive(onLab, true).activeId, "vps");
  assert.equal(withRemoteOnlyActive(onLab, false), onLab, "off: the same state");
  const noServer = state("lab", LAB, HOME);
  assert.equal(withRemoteOnlyActive(noServer, true), noServer, "no saved server: stays on the workspace");
});

test("the mode leaves out This computer's address only while it applies", () => {
  const LOCAL = "http://127.0.0.1:8799", at = { on: false, state: state("vps", VPS) };
  const mode = createRemoteOnly({ on: () => at.on, state: () => at.state, localOrigin: () => LOCAL });
  assert.deepEqual([mode.applies(), mode.hides(LOCAL)], [false, false], "off");
  at.on = true;
  assert.deepEqual([mode.applies(), mode.hides(LOCAL), mode.hides(VPS.origin)], [true, true, false]);
  at.state = state("local", HOME);
  assert.deepEqual([mode.applies(), mode.hides(LOCAL)], [false, false], "the last saved server is gone");
});

test("main asks the mode for every surface that names a place", () => {
  const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
  for (const wired of [
    "places: () => [...(remoteOnly.applies() ? [] : [{ id: LOCAL_ID, local: true }])",
    "computer: () => !remoteOnly.applies() &&",
    "onShowLocal: remoteOnly.applies() ? showThisComputer : null",
    "changed: () => remoteOnlyChanged()",
    "changed: remoteOnly.changed",
  ]) assert.ok(main.includes(wired), wired);
  assert.equal(main.split("hides: remoteOnly.hides").length - 1, 3, "Glance, the strip and notifications");
});
