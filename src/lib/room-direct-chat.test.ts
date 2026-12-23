import { describe, expect, it } from "vitest";
import type { Message } from "@/state/store";
import { ownRequestBefore } from "./room-direct-chat";
import type { SessionState } from "./session";

const line = (id: string, role: "user" | "bot", text: string, extra: object = {}) => ({ id, role, kind: "text", at: 1, text, ...extra }) as Message;
const reply = line("r", "bot", "Ask me in my own chat.");
const here: SessionState = { kind: "loopback" };
const signedIn = (speaker?: string): SessionState => ({ kind: "session", id: "s", label: "", scopes: [], expiresAt: 1, ...(speaker ? { speaker } : {}) });
const ada = { sender: { id: "p_ada", name: "Ada" } };
const from = (extra: object, viewer: SessionState | null) => ownRequestBefore([line("a", "user", "Older", ada), line("b", "user", "Turn it on", extra), reply], reply, viewer, "Scout");

describe("the request a room reply takes to a direct chat", () => {
  it("is the last request before the reply, without its files", () => {
    const asked = line("b", "user", 'Turn on the browser\n\n<attached-file path="/work/plan.md" name="plan.md" />');
    expect(ownRequestBefore([line("a", "user", "Hello"), asked, line("x", "bot", "Notes"), reply, line("c", "user", "Later")], reply, here, "Scout")).toBe("Turn on the browser");
  });

  it("goes along for the person whose key is on it, and for the person at the computer when it names nobody", () => {
    expect(from(ada, signedIn("p_ada"))).toBe("Turn it on");
    expect(from({}, here)).toBe("Turn it on");
  });

  it.each([
    ["another person's", { sender: { id: "p_ben", name: "Ben" } }, signedIn("p_ada")],
    ["a person's without an id", { sender: { name: "Ada" } }, signedIn("p_ada")],
    ["a signed-in person's, for the person at the computer", ada, here],
    ["the computer owner's, for a signed-in person", {}, signedIn("p_ada")],
    ["a person's, for a session from a server that names no key", ada, signedIn()],
    ["not known to be the viewer's yet", {}, null],
    ["from a browser the server does not trust as its owner", {}, { kind: "loopback", trust: "service" }],
    ["a routine's goal", { channelMode: "goal" }, here],
    ["a calendar call", { sendId: "calendar_c1_1700000000000" }, here],
    ["a goal with the viewer's key", { ...ada, channelMode: "goal" }, signedIn("p_ada")],
    ["a calendar call with the viewer's key", { ...ada, sendId: "calendar_c1_1700000000000" }, signedIn("p_ada")],
    ...["via", "automation", "automated", "relay", "relayed", "peerAsk", "aside", "fromTodo", "reaction"].map((mark) => [`marked ${mark}`, { ...ada, [mark]: true }, signedIn("p_ada")]),
  ] as [string, object, SessionState | null][])("stays behind when it is %s, and no older line takes its place", (_name, extra, viewer) => {
    expect(from(extra, viewer)).toBe("");
  });

  it("stays in the reply's thread, and leaves threads out for a reply in the room", () => {
    const root = line("root", "user", "Start here", ada);
    const inThread = line("t", "user", "Only in the thread", { ...ada, threadRootId: "root" });
    const other = line("n", "user", "In the room", ada);
    const threadReply = line("tr", "bot", "Ok", { threadRootId: "root" });
    const ask = (lines: Message[], to: Message) => ownRequestBefore(lines, to, signedIn("p_ada"), "Scout");
    expect(ask([root, inThread, threadReply, reply], reply)).toBe("Start here");
    expect(ask([root, inThread, other, threadReply], threadReply)).toBe("Only in the thread");
    expect(ask([root, other, threadReply], threadReply)).toBe("Start here");
  });

  it("drops the bot's own name in front, and no other name", () => {
    const asked = (text: string) => ownRequestBefore([line("a", "user", text), reply], reply, here, "Scout");
    expect(["@Scout turn it on", "@scout, turn it on", "@Scouting turn it on", "Ask @Scout"].map(asked)).toEqual(["turn it on", "turn it on", "@Scouting turn it on", "Ask @Scout"]);
  });

  it("is empty when the reply is not in the loaded transcript", () => {
    expect(ownRequestBefore([line("a", "user", "Hello")], reply, here, "Scout")).toBe("");
  });
});
