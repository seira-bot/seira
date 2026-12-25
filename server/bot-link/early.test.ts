import { describe, expect, it } from "vitest";

import type { HandoffView } from "../coordinator.ts";
import { createEarly } from "./early.ts";
import { linkedId, type ResultFrame } from "./protocol.ts";

const PEER = "abcdef01", OTHER = "abcdef02";
const result = (id: string, text = "done"): ResultFrame => ({ t: "result", id, ok: true, text });

function early() {
  const nodes = new Map<string, HandoffView>(), settled = new Set<string>();
  const add = (id: string, more: Partial<HandoffView> = {}) => { nodes.set(id, { id, parentId: "turn", botId: linkedId(PEER, "writer"), status: "queued", ...more } as HandoffView); };
  return { nodes, settled, add, results: createEarly((id) => nodes.get(id), (id) => settled.has(id)) };
}

describe("a result that comes before its hand-off runs again", () => {
  it("is kept once, the newest copy, and given to the hand-off once", () => {
    const { add, results } = early();
    add("one");
    expect(results.hold(PEER, result("one", "first"))).toBe(true);
    expect(results.hold(PEER, result("one", "second"))).toBe(true);
    expect(results.take(PEER, "one")).toEqual(result("one", "second"));
    expect(results.take(PEER, "one")).toBeUndefined();
  });

  it("is not kept for work that is unknown, over, has its result, or is no hand-off, and not from another place (security)", () => {
    const { add, settled, results } = early();
    for (const status of ["completed", "failed", "cancelled"] as const) add(status, { status });
    add("settled");
    settled.add("settled");
    add("root", { parentId: undefined });
    add("local", { botId: "writer" });
    add("mine");
    for (const id of ["unknown", "completed", "failed", "cancelled", "settled", "root", "local"]) expect([id, results.hold(PEER, result(id)), results.waits(PEER, id)]).toEqual([id, false, false]);
    expect(results.hold(OTHER, result("mine"))).toBe(false);
    expect(results.waits(OTHER, "mine")).toBe(false);
    expect(results.hold(PEER, result("mine"))).toBe(true);
    expect(results.take(OTHER, "mine")).toBeUndefined();
  });

  it("goes when the link to its place ends, and when its work ended without it", () => {
    const { nodes, add, results } = early();
    add("one");
    add("two", { botId: linkedId(OTHER, "clerk") });
    results.hold(PEER, result("one"));
    results.hold(OTHER, result("two"));
    results.drop(PEER);
    expect(results.take(PEER, "one")).toBeUndefined();
    nodes.get("two")!.status = "cancelled";
    results.hold(PEER, result("one"));
    expect(results.take(OTHER, "two")).toBeUndefined();
    results.drop(null);
    expect(results.take(PEER, "one")).toBeUndefined();
  });
});
