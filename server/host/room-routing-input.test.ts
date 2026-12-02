import { describe, expect, it } from "vitest";
import { GROUP_CONTEXT_MESSAGES } from "./room-transcript.ts";
import { roomRoutingInput, routingHistory } from "./room-routing-input.ts";
import type { Message } from "../store.ts";

let counter = 0;
const line = (text: string, extra: Partial<Message> = {}): Message =>
  ({ id: `m${++counter}`, role: "user", kind: "text", text, at: counter, ...extra }) as Message;
const texts = (messages: readonly Message[]) => messages.map((m) => m.text);

describe("routingHistory", () => {
  const a = line("room line A");
  const root = line("the thread starts here");
  const b = line("room line B after the parent");
  const reply1 = line("first reply", { threadRootId: root.id });
  const reply2 = line("second reply", { role: "bot", threadRootId: root.id });
  const other = line("other thread parent");
  const otherReply = line("other thread reply", { threadRootId: other.id });
  const all = [a, root, b, reply1, reply2, other, otherReply];

  it("gives a room message the room lines without thread replies", () => {
    expect(texts(routingHistory(all, undefined))).toEqual(["room line A", "the thread starts here", "room line B after the parent", "other thread parent"]);
  });

  it("gives a thread message the room up to the parent and the thread only", () => {
    expect(texts(routingHistory(all, root.id))).toEqual(["room line A", "the thread starts here", "first reply", "second reply"]);
  });

  it("gives all lines when the parent of the thread is not readable", () => {
    expect(texts(routingHistory(all, "no-such-message"))).toEqual(texts(all));
  });

  it("keeps the old result for a room without threads", () => {
    const flat = [a, root, b];
    expect(routingHistory(flat, undefined)).toEqual(flat);
  });

  it("keeps the parent and the newest replies of a long thread", () => {
    const parent = line("long thread parent");
    const replies = Array.from({ length: GROUP_CONTEXT_MESSAGES + 5 }, (_, index) => line(`reply ${index}`, { threadRootId: parent.id }));
    const shown = routingHistory([parent, ...replies], parent.id);
    expect(shown).toHaveLength(GROUP_CONTEXT_MESSAGES);
    expect(shown[0]).toBe(parent);
    expect(shown.at(-1)).toBe(replies.at(-1));
  });

  it("leaves out lines that are not text", () => {
    const note = line("", { kind: "activity" });
    expect(routingHistory([a, note, root], undefined)).toEqual([a, root]);
  });
});

describe("roomRoutingInput with a scoped history", () => {
  it("sends the thread lines as the recent lines", () => {
    const parent = line("parent");
    const reply = line("a reply", { threadRootId: parent.id });
    const input = roomRoutingInput("Room", "next", [], routingHistory([parent, reply, line("room only")], parent.id), "Ada");
    expect(input.recent.map((entry) => entry.text)).toEqual(["parent", "a reply"]);
  });
});
