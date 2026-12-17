import { describe, expect, it } from "vitest";

import type { Message } from "../store.ts";
import { createBotTaskMarksHost } from "./bot-task-marks-host.ts";

const rex = { id: "b1", name: "Rex" };

function host(opts: { room?: boolean; origin?: string; generation?: string } = {}) {
  const lines: Message[] = [{ id: "m1", role: "user", kind: "text", text: "Tidy the Spending tab", at: 1 } as Message];
  const request = { generation: "g1", generations: new Set(["g1"]), kind: "person", origin: { kind: opts.origin ?? "user" }, messageId: "m1" };
  const made = createBotTaskMarksHost({
    store: {
      messagesFor: () => lines,
      groupByThread: () => (opts.room ? { id: "room" } as never : undefined),
      setReaction: (_threadId, messageId, by, reaction) => {
        const line = lines.find((one) => one.id === messageId)!;
        line.reactions = [...(line.reactions ?? []).filter((entry) => entry.by !== by), ...(reaction ? [{ ...reaction, by }] : [])];
        return line;
      },
    },
    coordinator: { awaitingTeammateThreads: () => new Set<string>() },
    request: () => request,
    generation: () => opts.generation ?? "g1",
  });
  return { ...made, lines };
}

describe("react_to_task on the host", () => {
  it("marks the line that started a turn a person began", () => {
    const { markTaskByBot, lines } = host();
    expect(markTaskByBot(rex, "t", "g1", "ready")).toEqual({ ok: true, emoji: "🫡" });
    expect(lines[0]!.reactions?.[0]).toMatchObject({ by: "bot:b1", mark: "ready" });
  });

  it("refuses a mark the bot may not choose", () => {
    expect(host().markTaskByBot(rex, "t", "g1", "done")).toMatchObject({ ok: false, status: 400 });
  });

  it("refuses a turn no person started, another generation, and a room", () => {
    expect(host({ origin: "routine" }).markTaskByBot(rex, "t", "g1", "ready")).toMatchObject({ ok: false, status: 409 });
    expect(host().markTaskByBot(rex, "t", "g2", "ready")).toMatchObject({ ok: false, status: 409 });
    expect(host({ room: true }).markTaskByBot(rex, "t", "g1", "ready")).toMatchObject({ ok: false, status: 409 });
  });
});
