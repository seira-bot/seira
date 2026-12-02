import { describe, expect, it } from "vitest";

import { placeFacts, type PlaceSeat } from "@/lib/place-view";
import { initialState, reducer, type Bot, type InstanceInfo } from "@/state/store";
import { knownInstances } from "@/state/known-instances";

const engine = (instanceId: string, extra: Partial<InstanceInfo> = {}): InstanceInfo => ({
  instanceId, driverKind: "claudeAgent", displayName: instanceId, access: "subscription",
  snapshot: { state: "available", authenticated: true },
  models: { default: `${instanceId}-m`, options: [{ id: `${instanceId}-m`, label: `${instanceId} label` }] },
  ...extra,
} as InstanceInfo);

describe("hidden AIs in the store", () => {
  it("keeps the hidden list when an answer brings one, and when it brings none", () => {
    const hidden = [engine("claude")];
    const first = reducer(initialState, { type: "instances", instances: [engine("codex")], hidden });
    expect(first.hiddenInstances).toEqual(hidden);
    const second = reducer(first, { type: "instances", instances: [engine("codex")] });
    expect(second.hiddenInstances).toEqual(hidden);
    expect(reducer(second, { type: "instances", instances: [], hidden: [] }).hiddenInstances).toEqual([]);
  });

  it("knownInstances adds the hidden AIs that are not in the visible list", () => {
    const visible = engine("codex"), hidden = engine("claude");
    expect(knownInstances({ instances: [visible], hiddenInstances: [hidden, engine("codex")] }).map((instance) => instance.instanceId)).toEqual(["codex", "claude"]);
    expect(knownInstances({ instances: [visible] })).toEqual([visible]);
  });

  it("a bot on a hidden AI keeps that AI's desktop and browser", () => {
    const bot = { name: "Kiwi", modelSelection: { instanceId: "claude", model: "claude-m" }, toolScope: undefined } as unknown as Bot;
    const seat = { plan: false, role: "admin", mode: "advanced", server: "local" } as unknown as PlaceSeat;
    const hidden = engine("claude", { capabilities: { computerMcp: true, browserMcp: true } } as Partial<InstanceInfo>);
    const without = placeFacts({ bot, place: "auto", seat, config: null, instances: [] });
    expect(without.engine).toMatchObject({ computer: false, browser: false, model: "claude-m" });
    const found = placeFacts({ bot, place: "auto", seat, config: null, instances: knownInstances({ instances: [], hiddenInstances: [hidden] }) });
    expect(found.engine).toMatchObject({ computer: true, browser: true, model: "claude label" });
  });
});
