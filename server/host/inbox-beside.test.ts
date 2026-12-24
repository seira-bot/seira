import { describe, expect, it } from "vitest";
import type { Message } from "../store.ts";
import { besideLine, hasUnreadReply, SAME_WORK_MS } from "./inbox-beside.ts";

const MINUTE = 60_000;
const own = (message: Message) => message.role === "user" && !message.peerAsk;
const say = (id: string, role: "user" | "bot", minute: number, over: Partial<Message> = {}) => ({ id, role, kind: "text", text: id, at: minute * MINUTE, ...over }) as Message;
const line = { id: "line", at: 0 };
const told = say("line", "bot", 0, { inbox: { kind: "message", from: { name: "Eli" } } });

describe("what is unread beside an inbox line", () => {
  it("is nothing for the reply the line is about, activity and other lines after it", () => {
    const after = [say("tool", "bot", 1, { kind: "activity" }), say("sum", "bot", 1, { kind: "digest" }), say("line-2", "bot", 2, { inbox: told.inbox })];
    expect(besideLine([told, ...after], line, undefined, own)).toBe("nothing");
    expect(besideLine([say("ask", "user", -2), say("report", "bot", -1), say("sum", "bot", 1, { kind: "digest" })], { id: "not-a-message", at: 0 }, undefined, own)).toBe("nothing");
  });

  it("is more of the same work until someone writes, for ten minutes", () => {
    expect(besideLine([told, say("rest", "bot", 1)], line, undefined, own)).toBe("more");
    expect(besideLine([told, say("rest", "bot", 1)], line, "rest", own)).toBe("nothing");
    expect(besideLine([told, say("late", "bot", SAME_WORK_MS / MINUTE + 1)], line, undefined, own)).toBe("reply");
  });

  it("is another reply after the person or a bot wrote there, however soon", () => {
    expect(besideLine([told, say("answer", "user", 1), say("new", "bot", 3)], line, undefined, own)).toBe("reply");
    expect(besideLine([told, say("handed", "user", 1, { peerAsk: { botId: "a", name: "Ava" } } as Partial<Message>), say("new", "bot", 3)], line, undefined, own)).toBe("reply");
    expect(besideLine([told, say("answer", "user", 1), say("new", "bot", 3)], line, "new", own), "once read").toBe("nothing");
  });

  it("is another reply when one from before the line was never read", () => {
    const before = [say("ask", "user", -9), say("earlier", "bot", -8), say("handed", "user", -2, { peerAsk: { botId: "a", name: "Ava" } } as Partial<Message>), told];
    expect(besideLine(before, line, undefined, own)).toBe("reply");
    expect(besideLine(before, line, "earlier", own)).toBe("nothing");
  });
});

it("knows an unread reply in the inbox's own conversation from its lines", () => {
  expect(hasUnreadReply([told], undefined, own)).toBe(false);
  expect(hasUnreadReply([told, say("ask", "user", 1), say("reply", "bot", 2), { ...told, id: "line-2", at: 3 * MINUTE }], undefined, own)).toBe(true);
  expect(hasUnreadReply([told, say("ask", "user", 1), say("reply", "bot", 2)], "reply", own)).toBe(false);
});
