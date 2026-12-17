import { describe, expect, it } from "vitest";

import { botMarkKey, botMarkOf, isBotMarkEntry } from "../shared/bot-task-marks.ts";
import { createBotTaskMarks } from "./bot-task-marks.ts";
import type { Message } from "./store.ts";

function fakeStore(lines: Message[]) {
  return {
    messagesFor: () => lines,
    setReaction(_threadId: string, messageId: string, by: string, reaction: Omit<NonNullable<Message["reactions"]>[number], "by"> | null) {
      const line = lines.find((one) => one.id === messageId);
      if (!line) return null;
      const next = [...(line.reactions ?? []).filter((entry) => entry.by !== by), ...(reaction ? [{ ...reaction, by }] : [])];
      line.reactions = next.length ? next : undefined;
      return line;
    },
  };
}

const rex = { id: "b1", name: "Rex" };
const person = (extra: Partial<Message> = {}): Message => ({ id: "m1", role: "user", kind: "text", text: "Tidy the Spending tab", at: 1, ...extra } as Message);
const markOf = (lines: Message[]) => botMarkOf(lines[0]!.reactions, rex.id);

describe("a bot's marks on a person's task line", () => {
  it("shows seen, then the bot's ready, then done when the turn ends well", () => {
    const lines = [person()];
    const marks = createBotTaskMarks({ store: fakeStore(lines) });
    marks.turnStarted("t", "m1", rex);
    expect(markOf(lines)).toBe("seen");
    expect(marks.chose("t", "m1", rex, "ready")).toBe(true);
    expect(lines[0]!.reactions).toEqual([expect.objectContaining({ by: botMarkKey("b1"), emoji: "🫡", botId: "b1", mark: "ready", name: "Rex" })]);
    marks.turnEnded("t", "m1", rex, { ok: true, stopped: false, continues: false });
    expect(markOf(lines)).toBe("done");
  });

  it("drops seen after a plain answer, keeps understood and unsure", () => {
    const lines = [person()];
    const marks = createBotTaskMarks({ store: fakeStore(lines) });
    marks.turnStarted("t", "m1", rex);
    marks.turnEnded("t", "m1", rex, { ok: true, stopped: false, continues: false });
    expect(lines[0]!.reactions).toBeUndefined();
    marks.chose("t", "m1", rex, "understood");
    marks.turnEnded("t", "m1", rex, { ok: true, stopped: false, continues: false });
    expect(markOf(lines)).toBe("understood");
    marks.chose("t", "m1", rex, "unsure");
    marks.turnEnded("t", "m1", rex, { ok: true, stopped: false, continues: false });
    expect(markOf(lines)).toBe("unsure");
  });

  it("marks stuck when the turn fails or is stopped, unless the work goes on", () => {
    const lines = [person()];
    const marks = createBotTaskMarks({ store: fakeStore(lines) });
    marks.chose("t", "m1", rex, "ready");
    marks.turnEnded("t", "m1", rex, { ok: false, stopped: false, continues: true });
    expect(markOf(lines)).toBe("ready");
    marks.turnEnded("t", "m1", rex, { ok: true, stopped: true, continues: false });
    expect(markOf(lines)).toBe("stuck");
  });

  it("keeps ready while a teammate's answer is awaited", () => {
    const lines = [person()];
    const marks = createBotTaskMarks({ store: fakeStore(lines) });
    marks.chose("t", "m1", rex, "ready");
    marks.turnEnded("t", "m1", rex, { ok: true, stopped: false, continues: true });
    expect(markOf(lines)).toBe("ready");
  });

  it("reads on after the person answers its question, and keeps a chosen mark on a continuation", () => {
    const lines = [person()];
    const marks = createBotTaskMarks({ store: fakeStore(lines) });
    marks.chose("t", "m1", rex, "unsure");
    marks.answered("t", "m1", rex);
    expect(markOf(lines)).toBe("seen");
    marks.chose("t", "m1", rex, "ready");
    marks.turnStarted("t", "m1", rex);
    expect(markOf(lines)).toBe("ready");
  });

  it("marks only a line a person typed, and leaves people's reactions alone", () => {
    const lines = [person({ reactions: [{ emoji: "👀", by: "user", at: 1 }] })];
    const marks = createBotTaskMarks({ store: fakeStore(lines) });
    marks.chose("t", "m1", rex, "ready");
    expect(lines[0]!.reactions).toHaveLength(2);
    expect(lines[0]!.reactions!.filter(isBotMarkEntry)).toHaveLength(1);
    expect(lines[0]!.reactions!.find((entry) => entry.by === "user")?.emoji).toBe("👀");

    const bots = [{ ...person(), role: "bot" } as Message];
    expect(createBotTaskMarks({ store: fakeStore(bots) }).chose("t", "m1", rex, "ready")).toBe(false);
    const peer = [person({ peerAsk: { botId: "b2", name: "Kentas" } })];
    expect(createBotTaskMarks({ store: fakeStore(peer) }).chose("t", "m1", rex, "ready")).toBe(false);
    const thumbs = [person({ reaction: "👍" })];
    expect(createBotTaskMarks({ store: fakeStore(thumbs) }).chose("t", "m1", rex, "ready")).toBe(false);
  });
});
