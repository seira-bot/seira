import assert from "node:assert/strict";
import test from "node:test";
import { arrangePlaces, createRailArrange, MAX_ARRANGED, parseArrange, PLACE_ICONS } from "./rail-arrange.mjs";

const row = (id, group) => ({ id, name: id, ...(group ? { group } : {}) });
const EMPTY = { v: 1, order: [], icons: {} };

test("parseArrange keeps only a clean record and answers an empty one for anything else", () => {
  for (const bad of [null, undefined, "x", 3, [], { v: 2, order: ["a"] }, { order: ["a"] }]) assert.deepEqual(parseArrange(bad), EMPTY);
  const record = parseArrange({ v: 1, order: ["a", "a", 7, "", "b\u0001", "x".repeat(201), "c"], icons: { a: "rocket", b: "not-an-icon", c: 4, "": "star", __proto__: "star" } });
  assert.deepEqual(record, { v: 1, order: ["a", "c"], icons: { a: "rocket" } });
  const many = parseArrange({ v: 1, order: Array.from({ length: 300 }, (_, index) => `p${index}`), icons: {} });
  assert.equal(many.order.length, 200);
  assert.deepEqual(parseArrange({ v: 1, order: "a", icons: [] }), EMPTY);
  assert.ok(PLACE_ICONS.every(key => /^[a-z0-9-]+$/.test(key)) && Object.isFrozen(PLACE_ICONS));
});

test("arrangePlaces orders inside a group, puts unnamed rows after the named ones and never crosses a group", () => {
  const places = [row("a", "g1"), row("b", "g1"), row("c", "g1"), row("d", "g2"), row("e", "g2")];
  const sorted = arrangePlaces(places, { ...EMPTY, order: ["e", "c", "a", "d"] });
  assert.deepEqual(sorted.map(place => place.id), ["c", "a", "b", "e", "d"], "b is not named: after the named, c and a by their index; e before d");
  assert.deepEqual(arrangePlaces(places, { ...EMPTY, order: ["d", "b"] }).map(place => place.id), ["b", "a", "c", "d", "e"], "unnamed rows keep their own order");
  const plain = [row("a"), row("b"), row("c")];
  assert.deepEqual(arrangePlaces(plain, { ...EMPTY, order: ["c", "a"] }).map(place => place.id), ["c", "a", "b"], "no group at all counts as one group");
  assert.deepEqual(arrangePlaces(plain, EMPTY), plain);
  const apart = [row("a", "g1"), row("b", "g2"), row("c", "g1")];
  assert.deepEqual(arrangePlaces(apart, { ...EMPTY, order: ["c", "b", "a"] }).map(place => place.id), ["a", "b", "c"], "runs of one group that are not next to each other stay apart");
});

test("arrangePlaces adds an icon only for a known key and does not change its input", () => {
  const places = [row("a"), row("b"), row("c")];
  const before = JSON.stringify(places);
  const out = arrangePlaces(places, { v: 1, order: [], icons: { a: "rocket", b: "bogus", toString: "star" } });
  assert.deepEqual(out.map(place => place.icon), ["rocket", undefined, undefined]);
  assert.equal("icon" in out[1], false);
  assert.equal(JSON.stringify(places), before);
  assert.notEqual(out, places);
});

const fakeFile = (start, fail = false) => {
  const state = { value: start, writes: [], fail };
  return { state, read: () => { if (state.value === undefined) throw new Error("ENOENT"); return state.value; }, write: value => { if (state.fail) throw new Error("EROFS"); state.writes.push(value); state.value = value; } };
};

test("a missing or damaged file is an empty record, and the file is read once", () => {
  let reads = 0;
  const file = { read: () => { reads++; throw new Error("bad json"); }, write: () => {} };
  const arrange = createRailArrange({ file });
  assert.deepEqual(arrange.record(), EMPTY);
  assert.equal(arrange.arranged(), false);
  assert.equal(reads, 1);
  assert.deepEqual(createRailArrange({ file: fakeFile({ v: 1, order: "x" }) }).record(), EMPTY);
});

test("setOrder keeps the saved slot of places that are not listed now, writes the file and says it changed", () => {
  const file = fakeFile({ v: 1, order: ["x", "a", "b"], icons: { a: "star" } });
  let changes = 0;
  const arrange = createRailArrange({ file, changed: () => { changes++; } });
  assert.equal(arrange.arranged(), true);
  assert.deepEqual(arrange.setOrder(["b", "a", "zzz"], ["a", "b", "c"]), { outcome: "saved" });
  assert.deepEqual(arrange.record(), { v: 1, order: ["b", "a", "x"], icons: { a: "star" } }, "zzz is not listed: dropped; x keeps its place after the listed ones");
  assert.equal(changes, 1);
  assert.deepEqual(file.state.writes.at(-1), arrange.record());
});

test("setIcon saves or forgets an icon, reset clears the order but keeps the icons", () => {
  const file = fakeFile(undefined);
  const arrange = createRailArrange({ file });
  arrange.setOrder(["a", "b"], ["a", "b"]);
  assert.deepEqual(arrange.setIcon("a", "rocket"), { outcome: "saved" });
  assert.deepEqual(arrange.record().icons, { a: "rocket" });
  arrange.reset();
  assert.deepEqual(arrange.record(), { v: 1, order: [], icons: { a: "rocket" } });
  assert.equal(arrange.arranged(), false);
  arrange.setIcon("a", null);
  assert.deepEqual(arrange.record().icons, {});
});

test("setIcon keeps at most MAX_ARRANGED icons: a new place is refused when full, a place with one can still change it", () => {
  const icons = Object.fromEntries(Array.from({ length: MAX_ARRANGED }, (_, index) => [`p${index}`, "star"]));
  const file = fakeFile({ v: 1, order: [], icons });
  const arrange = createRailArrange({ file });
  assert.deepEqual(arrange.setIcon("new", "rocket"), { outcome: "failed" });
  assert.equal(Object.hasOwn(arrange.record().icons, "new"), false);
  assert.equal(file.state.writes.length, 0, "nothing written");
  assert.deepEqual(arrange.setIcon("p0", "rocket"), { outcome: "saved" });
  assert.deepEqual(arrange.setIcon("p1", null), { outcome: "saved" });
  assert.deepEqual(arrange.setIcon("new", "rocket"), { outcome: "saved" }, "room again once one is forgotten");
  assert.equal(Object.keys(arrange.record().icons).length, MAX_ARRANGED);
  assert.deepEqual(parseArrange(file.state.writes.at(-1)), arrange.record(), "the saved file reads back the same");
});

test("a write that fails answers failed and leaves the record as it was", () => {
  const file = fakeFile({ v: 1, order: ["a"], icons: {} });
  let changes = 0;
  const arrange = createRailArrange({ file, changed: () => { changes++; } });
  arrange.record();
  file.state.fail = true;
  assert.deepEqual(arrange.setOrder(["b"], ["a", "b"]), { outcome: "failed" });
  assert.deepEqual(arrange.setIcon("a", "star"), { outcome: "failed" });
  assert.deepEqual(arrange.reset(), { outcome: "failed" });
  assert.deepEqual(arrange.record(), { v: 1, order: ["a"], icons: {} });
  assert.equal(changes, 0);
});
