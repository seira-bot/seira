import { describe, expect, it } from "vitest";

import type { Message } from "../store.ts";
import { roomRoutingInput, routingHistory } from "./room-routing-input.ts";

let at = 0;
const row = (id: string, fields: Partial<Message>): Message => ({ id, at: at++, role: "user", kind: "text", ...fields });
const editor = { botId: "editor", name: "Editor", color: "green" };

const log = (): Message[] => [
  row("a", { text: "Before the parent." }),
  row("root", { text: "Which date works?" }),
  row("later", { text: "Room line after the parent." }),
  row("r1", { text: "Thread reply.", threadRootId: "root" }),
  row("r2", { role: "bot", text: "The 5th.", from: editor, threadRootId: "root" }),
  row("tool", { role: "bot", kind: "activity", tool: { name: "Bash", ok: true } }),
  row("latest", { text: "Back to the room." }),
];
const ids = (messages: Message[]) => messages.map((m) => m.id);

describe("routingHistory", () => {
  it("gives a room message only the lines outside threads", () => {
    expect(ids(routingHistory(log(), {}, 20))).toEqual(["a", "root", "later", "latest"]);
  });

  it("gives a thread message the room before the parent, the parent and its replies, not the room after it", () => {
    expect(ids(routingHistory(log(), { threadRootId: "root" }, 20))).toEqual(["a", "root", "r1", "r2"]);
  });

  it("keeps the newest lines when the limit is smaller", () => {
    expect(ids(routingHistory(log(), { threadRootId: "root" }, 2))).toEqual(["r1", "r2"]);
  });

  it("never lets a thread line reach the router input of a room message", () => {
    const input = roomRoutingInput("Room", "Hello", [], routingHistory(log(), {}, 20), "Omkar");
    expect(JSON.stringify(input.recent)).not.toContain("Thread reply.");
    expect(JSON.stringify(input.recent)).toContain("Room line after the parent.");
    const inThread = roomRoutingInput("Room", "Hello", [], routingHistory(log(), { threadRootId: "root" }, 20), "Omkar");
    expect(JSON.stringify(inThread.recent)).toContain("Thread reply.");
    expect(JSON.stringify(inThread.recent)).not.toContain("Room line after the parent.");
  });
});
