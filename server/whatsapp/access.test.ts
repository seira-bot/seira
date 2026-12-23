import { describe, expect, it } from "vitest";

import { cannotPost, type ChatFacts, roleIn } from "./access.ts";
import type { WaHolder, WaNumber } from "./numbers-config.ts";

const CHAT = "1555010001@s.whatsapp.net";
const chat = (more: Partial<ChatFacts> = {}): ChatFacts => ({ kind: "direct", addresses: [CHAT], isNew: false, ...more });
const number = (...holders: WaHolder[]): WaNumber => ({ id: "n1", holders, rules: [], groups: "always", privateChats: [], dailyLimit: 30 });
const team = (more: Partial<WaHolder> = {}): WaHolder => ({ id: "d1", kind: "department", role: "send", scope: "all", members: ["b1"], ...more });
const inTeam = new Map([["d1", new Set(["b1"])]]);

describe("the role of a bot in a chat", () => {
  it("comes from a department only while the record and the department both have the bot", () => {
    expect(roleIn(number(team()), "b1", chat(), inTeam)).toBe("send");
    expect(roleIn(number(team()), "b1", chat(), new Map([["d1", new Set<string>()]]))).toBeUndefined();
    expect(roleIn(number(team()), "b1", chat(), new Map())).toBeUndefined();
    expect(roleIn(number(team({ members: [] })), "b1", chat(), inTeam)).toBeUndefined();
    expect(roleIn(number(team({ members: undefined })), "b1", chat(), inTeam)).toBeUndefined();
  });

  it("comes from the bot's own record before a department", () => {
    expect(roleIn(number(team({ role: "answers" }), { id: "b1", kind: "bot", role: "read", scope: "all" }), "b1", chat(), inTeam)).toBe("read");
  });

  it("covers only new chats, or only the chosen ones, when the record says so", () => {
    const own = (more: Partial<WaHolder>): WaNumber => number({ id: "b1", kind: "bot", role: "read", scope: "new", ...more });
    expect(roleIn(own({}), "b1", chat(), new Map())).toBeUndefined();
    expect(roleIn(own({}), "b1", chat({ isNew: true }), new Map())).toBe("read");
    expect(roleIn(own({ scope: "chosen", chats: ["other@lid"] }), "b1", chat(), new Map())).toBeUndefined();
    expect(roleIn(own({ scope: "chosen", chats: [CHAT] }), "b1", chat(), new Map())).toBe("read");
  });

  it("is none in a community", () => {
    expect(roleIn(number(team()), "b1", chat({ kind: "community" }), inTeam)).toBeUndefined();
  });
});

it.each([
  [{ kind: "direct" }, undefined],
  [{ kind: "community", weAdmin: true }, "community"],
  [{ kind: "newsletter", adminsOnly: false }, "channel"],
  [{ kind: "newsletter", weAdmin: true }, undefined],
  [{ kind: "announcement", adminsOnly: false }, "announcement"],
  [{ kind: "announcement", weAdmin: true }, undefined],
  [{ kind: "group" }, "group_unknown"],
  [{ kind: "group", adminsOnly: true }, "admins_only"],
  [{ kind: "group", adminsOnly: true, weAdmin: true }, undefined],
  [{ kind: "group", adminsOnly: false }, undefined],
] satisfies [Pick<ChatFacts, "kind" | "weAdmin" | "adminsOnly">, ReturnType<typeof cannotPost>][])("says for %j if the number can write: %s", (facts, expected) => {
  expect(cannotPost(facts)).toBe(expected);
});
