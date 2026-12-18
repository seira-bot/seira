import { afterEach, describe, expect, it } from "vitest";

import { forgetPresence, markUnwatchedSend, onThreadSeen, personAsks, sawThread, seenWithin, takeUnwatchedSend } from "./thread-presence.ts";

afterEach(() => forgetPresence());

describe("thread presence", () => {
  it("tells listeners when a person opens or reads a conversation, but not when they ask in it", () => {
    const heard: string[] = [];
    const stop = onThreadSeen((threadId) => heard.push(threadId));
    sawThread("opened", 1_000);
    personAsks.set("asked", 2_000);
    expect(heard).toEqual(["opened"]);
    // An ask is still a sighting.
    expect(seenWithin("asked", 10, 2_005)).toBe(true);
    stop();
    sawThread("later");
    expect(heard).toEqual(["opened"]);
  });

  it("keeps recording sightings when a listener throws", () => {
    const stop = onThreadSeen(() => { throw new Error("listener failed"); });
    expect(() => sawThread("t", 5_000)).not.toThrow();
    expect(seenWithin("t", 10, 5_005)).toBe(true);
    stop();
  });

  it("records an unwatched ask as an ask, but not as a sighting (seira run --json)", () => {
    personAsks.setUnwatched("scripted", 3_000);
    expect(personAsks.get("scripted")).toBe(3_000);
    expect(seenWithin("scripted", 30 * 60_000, 3_005)).toBe(false);
    // a person who opened it before still counts
    sawThread("opened-before", 1_000);
    personAsks.setUnwatched("opened-before", 3_000);
    expect(seenWithin("opened-before", 30 * 60_000, 3_005)).toBe(true);
  });

  it("marks a send unwatched by thread and send id, once", () => {
    markUnwatchedSend("t", "send-1");
    expect(takeUnwatchedSend("other", "send-1")).toBe(false);
    expect(takeUnwatchedSend("t", undefined)).toBe(false);
    expect(takeUnwatchedSend("t", "send-1")).toBe(true);
    expect(takeUnwatchedSend("t", "send-1")).toBe(false);
  });
});
