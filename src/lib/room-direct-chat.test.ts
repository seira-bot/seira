import { describe, expect, it } from "vitest";
import type { Message } from "@/state/store";
import { ownRequestBefore } from "./room-direct-chat";

const line = (id: string, role: "user" | "bot", text: string, extra: Partial<Message> = {}) => ({ id, role, kind: "text", at: 1, text, ...extra }) as Message;
const reply = line("r", "bot", "Ask me in my own chat.");

describe("the request a room reply takes to the direct chat", () => {
  it("is the viewer's last request before the reply, without its files", () => {
    const asked = line("b", "user", 'Turn on the browser\n\n<attached-file path="/work/plan.md" name="plan.md" />');
    expect(ownRequestBefore([line("a", "user", "Hello"), asked, line("x", "bot", "Private notes"), reply, line("c", "user", "Later")], reply, "user")).toBe("Turn on the browser");
  });

  it.each([
    ["another person's", { sender: { id: "p_ben", name: "Ben" } }, "p_ada"],
    ["of a person while the viewer is not known yet", { sender: { id: "p_ada", name: "Ada" } }, "user"],
    ["of a person whose id is not known", { sender: { name: "Ada" } }, "p_ada"],
    ["the API's", { via: "api" }, "user"],
  ] as [string, Partial<Message>, string][])("is empty when the request is %s, even with an own line before it", (_name, extra, viewer) => {
    expect(ownRequestBefore([line("a", "user", "Mine"), line("b", "user", "Turn on the browser", extra), reply], reply, viewer)).toBe("");
  });

  it("stays in the reply's thread, and leaves threads out for a reply in the room", () => {
    const root = line("root", "user", "Start here", { sender: { id: "p_ada", name: "Ada" } });
    const inThread = line("t", "user", "Only in the thread", { threadRootId: "root" });
    const threadReply = line("tr", "bot", "Ok", { threadRootId: "root" });
    expect(ownRequestBefore([root, inThread, threadReply, reply], reply, "p_ada")).toBe("Start here");
    expect(ownRequestBefore([root, inThread, line("n", "user", "In the room"), threadReply], threadReply, "p_ada")).toBe("Only in the thread");
    expect(ownRequestBefore([root, line("n", "user", "In the room"), threadReply], threadReply, "p_ada")).toBe("Start here");
  });

  it("drops the bot's own name in front, and no other name", () => {
    const asked = (text: string) => ownRequestBefore([line("a", "user", text), reply], reply, "user", "Scout");
    expect(["@Scout turn it on", "@scout, turn it on", "@Scouting turn it on", "Ask @Scout"].map(asked)).toEqual(["turn it on", "turn it on", "@Scouting turn it on", "Ask @Scout"]);
  });

  it("is empty when the reply is not in the loaded transcript", () => {
    expect(ownRequestBefore([line("a", "user", "Hello")], reply, "user")).toBe("");
  });
});
