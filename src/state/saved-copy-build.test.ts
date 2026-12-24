import { describe, expect, it } from "vitest";
import { readSavedCopy, savedOwnerOf, SAVED_MESSAGES_MAX, type SavedOwner } from "@/lib/saved-copy";
import { buildSavedCopy } from "./saved-copy-build";
import { initialState, type AppState, type Bot, type Group, type Message } from "./store";

const owner: SavedOwner = { environmentId: "00000000-0000-4000-8000-000000000001", person: "owner", access: "owner" };
const SECRET = `sk-ant-${"a".repeat(30)}`;
const line = (id: string, extra: Partial<Message> = {}): Message => ({ id, role: "bot", kind: "text", text: `Line ${id}`, at: 1, ...extra });
const bot = (id: string, extra: Partial<Bot> = {}) => ({
  id, threadId: `t-${id}`, name: `Bot ${id}`, title: "", description: "Instructions of the bot", soul: "SOUL", notifications: true, color: "chrome", unread: false,
  modelSelection: { instanceId: "i", model: "m" }, avatarUrl: "/api/attachments/face.png", cwd: "/work/folder", vpsAlias: "box", messages: [], ...extra,
}) as Bot;
const room = (id: string, extra: Partial<Group> = {}) => ({ id, threadId: `t-${id}`, name: `Room ${id}`, memberIds: [], defaultResponder: "none", bulletin: "Notes", unread: false, createdAt: 1, messages: [], ...extra }) as unknown as Group;
const state = (extra: Partial<AppState>): AppState => ({ ...initialState, hydrated: true, ...extra });
const build = (extra: Partial<AppState>) => buildSavedCopy(state(extra), owner, 5, 6);

describe("what a saved copy holds", () => {
  it("keeps the rows in the app's order, with sections, status and unread", () => {
    const copy = build({
      bots: [bot("one", { unread: true }), bot("two", { section: "Ops", activity: "waiting-on-you" }), bot("three", { busy: true }), bot("gone", { hidden: true })],
      groups: [room("r", { section: "Ops", unread: true })], sections: ["Ops"], selectedId: "one",
    });
    expect(copy.sections.map((section) => [section.name, ...[...section.bots, ...section.rooms].map((row) => [row.id, row.status, row.unread])])).toEqual([
      [null, ["one", "idle", 1], ["three", "working", 0]], ["Ops", ["two", "waiting", 0], ["r", "idle", 1]],
    ]);
    expect(copy.chat?.ownerId).toBe("one");
  });

  it("saves only the listed fields: no file, picture, card, tool step, setting or secret", () => {
    const messages = [
      line("text", { text: `Key ${SECRET} and ![chart](/api/attachments/chart.png) data:image/png;base64,AAAA`, attachments: [{ name: "report.pdf" }] as never, png: "PIXELS", sendId: "send" }),
      line("tool", { kind: "activity", text: "ran", tool: { name: "Bash", output: "OUTPUT" } }), line("secret", { kind: "secret", text: "SECRET-CARD" }),
      line("screen", { kind: "screen", png: "PIXELS" }), line("card", { kind: "options", text: "CARD" }), line("empty", { text: " " }),
    ];
    const copy = build({ bots: [bot("one", { messages })], selectedId: "one", config: { profile: { email: "person@example.test" } } as never });
    expect(copy.chat?.messages.map((message) => message.id)).toEqual(["text"]);
    expect(Object.keys(copy.chat!.messages[0]!).sort()).toEqual(["at", "color", "id", "mine", "name", "text"]);
    expect(Object.keys(copy.sections[0]!.bots[0]!).sort()).toEqual(["body", "color", "id", "kind", "name", "status", "unread"]);
    const disk = JSON.stringify(copy);
    for (const word of [SECRET, "attachments", "report.pdf", "base64", "PIXELS", "OUTPUT", "SECRET-CARD", "CARD", "SOUL", "Instructions", "/work/folder", "box", "person@", "send"]) expect(disk).not.toContain(word);
  });

  it("keeps the latest 50 text messages of the open chat alone", () => {
    const many = Array.from({ length: 80 }, (_, n) => line(`m${n}`));
    const copy = build({ bots: [bot("one", { messages: many }), bot("two", { messages: [line("other")] })], selectedId: "one" });
    expect(copy.chat?.messages).toHaveLength(SAVED_MESSAGES_MAX);
    expect(copy.chat?.messages.at(-1)?.id).toBe("m79");
    expect(JSON.stringify(copy)).not.toContain("Line other");
  });

  it("takes words for a chat only where the person can write: not in a room that still needs its setup", () => {
    const thread = (extra: Partial<AppState>) => build(extra).chat?.threadId;
    expect(thread({ bots: [bot("one")], selectedId: "one" })).toBe("t-one");
    expect(thread({ bots: [bot("one", { yourAccess: "view" })], selectedId: "one" })).toBeNull();
    expect(thread({ groups: [room("r")], selectedId: "r" })).toBe("t-r");
    expect(thread({ groups: [room("r", { setupCompletedAt: null } as Partial<Group>)], selectedId: "r" })).toBeNull();
  });

  it("reads back as it was saved, and drops a field that something else added", () => {
    const copy = build({ bots: [bot("one", { messages: [line("a"), line("b", { role: "user" })] })], groups: [room("r")], selectedId: "one" });
    expect(readSavedCopy(structuredClone(copy), owner)).toEqual(copy);
    expect(readSavedCopy({ ...copy, token: "x" }, owner)).toEqual(copy);
    expect(readSavedCopy(copy, { ...owner, environmentId: "00000000-0000-4000-8000-000000000002" })).toBeNull();
    expect(readSavedCopy({ ...copy, environmentId: "00000000-0000-4000-8000-000000000002" }, owner)).toBeNull();
  });
});

describe("whose copy it is", () => {
  const environmentId = owner.environmentId, session = { kind: "session" as const, environmentId, id: "s1", label: "", scopes: ["client"], expiresAt: 0 };
  it("follows the server and the signed-in session, and needs both", () => {
    expect(savedOwnerOf({ kind: "loopback", environmentId })).toEqual(owner);
    expect(savedOwnerOf(session)?.person).toBe("session:s1");
    expect(savedOwnerOf({ ...session, scopes: ["admin"] })?.access).not.toBe(savedOwnerOf(session)?.access);
    for (const unknown of [{ kind: "loopback" as const }, { kind: "loopback" as const, trust: "service" as const, environmentId }, { ...session, environmentId: undefined }, { kind: "unauthenticated" as const, error: "" }, { kind: "unreachable" as const, error: "" }]) {
      expect(savedOwnerOf(unknown)).toBeNull();
    }
  });
});
