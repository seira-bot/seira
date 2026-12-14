import { describe, expect, it } from "vitest";

import type { Message } from "@/state/store";
import { RULER_MAX_GAP, RULER_MIN_GAP, lensBoost, plainSnippet, rulerLayout, rulerTurns, rulerView } from "./turn-ruler";

let seq = 0;
const user = (text: string, extra: Partial<Message> = {}): Message => ({ id: `u${++seq}`, role: "user", kind: "text", text, at: seq, ...extra });
const bot = (text: string, extra: Partial<Message> = {}): Message => ({ id: `b${++seq}`, role: "bot", kind: "text", text, at: seq, ...extra });
const speakerOf = (message: Message) => (message.from ? { name: message.from.name, color: message.from.color } : { name: "Kai" });

describe("rulerTurns", () => {
  it("opens one turn per message the person sent and keeps the first answer", () => {
    const turns = rulerTurns([bot("Hi, I'm Kai."), user("Fix the **build**"), bot("Done. The cert expired."), bot("Also bumped it."), user("Thanks")], { speakerOf });
    expect(turns.map((turn) => turn.prompt)).toEqual(["Fix the build", "Thanks"]);
    expect(turns[0]).toMatchObject({ answer: "Done. The cert expired.", speaker: { name: "Kai" } });
    expect(turns[1]!.answer).toBe("");
    expect(turns[1]!.speaker).toBeUndefined();
  });

  it("names the bot that answered first in a room", () => {
    const turns = rulerTurns([
      user("Who checks the PR?"),
      bot("I will.", { from: { botId: "n", name: "Nara", color: "purple" } }),
      bot("Me too.", { from: { botId: "o", name: "Ozu", color: "green" } }),
    ], { speakerOf });
    expect(turns[0]!.speaker).toEqual({ name: "Nara", color: "purple" });
  });

  it("marks a failed turn and a pinned one", () => {
    const failing: Message = { id: "f1", role: "bot", kind: "activity", at: 1, tool: { name: "error: provider down", ok: false } };
    const turns = rulerTurns([user("one"), failing, user("two"), bot("pinned answer", { id: "pin" })], { speakerOf, pinnedMessageId: "pin" });
    expect(turns.map((turn) => turn.pinned)).toEqual([false, true]);
    expect(turns.map((turn) => turn.failed)).toEqual([true, false]);
  });

  it("keeps a message with only files, and skips queued and empty ones", () => {
    const turns = rulerTurns([
      user("", { attachments: [{ id: "a", name: "a.png", mime: "image/png" } as never] }),
      user("   "),
      user("later", { queued: true }),
    ], { speakerOf });
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({ prompt: "", hasAttachments: true });
  });

  it("weighs a turn by how long its answers are", () => {
    const turns = rulerTurns([user("a"), bot("short"), user("b"), bot("x".repeat(600)), user("c"), bot("y".repeat(2000))], { speakerOf });
    expect(turns.map((turn) => turn.weight)).toEqual([1, 2, 3]);
  });
});

describe("plainSnippet", () => {
  it("drops code, links and markdown marks and cuts at a word", () => {
    expect(plainSnippet("See [the docs](https://x.y) and ```js\ncode()\n``` **now**")).toBe("See the docs and now");
    const long = plainSnippet("word ".repeat(100), 40);
    expect(long.length).toBeLessThanOrEqual(41);
    expect(long.endsWith("…")).toBe(true);
  });
});

describe("rulerLayout", () => {
  it("spaces a few turns at the widest gap", () => {
    expect(rulerLayout(6, 600)).toEqual({ gap: RULER_MAX_GAP, perTick: 1, ticks: 6 });
  });

  it("tightens the gap before it groups turns", () => {
    expect(rulerLayout(60, 400)).toEqual({ gap: 6, perTick: 1, ticks: 60 });
  });

  it("lets one line stand for several turns once even the smallest gap does not fit", () => {
    const layout = rulerLayout(500, 400);
    expect(layout.perTick).toBe(7);
    expect(layout.ticks * RULER_MIN_GAP).toBeLessThanOrEqual(400);
    expect(layout.ticks * layout.perTick).toBeGreaterThanOrEqual(500);
  });

  it("draws nothing without turns or room", () => {
    expect(rulerLayout(0, 400).ticks).toBe(0);
    expect(rulerLayout(5, 0).ticks).toBe(0);
  });
});

describe("rulerView", () => {
  it("reads the last turn that started above the reading line", () => {
    expect(rulerView([-500, -40, 120, 400, 900], 600)).toEqual({ active: 2, first: 2, last: 3 });
  });

  it("keeps a turn that began above the screen as the one in view", () => {
    expect(rulerView([-900, -300, 700], 600)).toEqual({ active: 1, first: 1, last: 1 });
  });

  it("skips turns whose rows are not drawn", () => {
    expect(rulerView([null, null, 300, 500], 600)).toEqual({ active: 2, first: 2, last: 3 });
    expect(rulerView([null, null], 600)).toBeNull();
  });
});

describe("lensBoost", () => {
  it("grows the pointed line most and fades over two neighbours", () => {
    expect([0, 1, 2, 3].map(lensBoost)).toEqual([14, 8, 3, 0]);
  });
});
