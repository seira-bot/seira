import assert from "node:assert/strict";
import test from "node:test";

import { remoteOnlyApplies, remoteOnlyAvailable, withRemoteOnlyActive } from "./remote-only.mjs";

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
