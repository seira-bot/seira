import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createAccessTurns, narrower, reachTokens, readersFrom, readersReach, type Reach, type RunningTurn } from "./access-turns.ts";

let dir = "";
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "seira-access-turns-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const reader = (levels: Record<string, string>, groups: string[] = []) => ({ level: (botId: string) => levels[botId] ?? "none", group: (groupId: string) => groups.includes(groupId) });

describe("what the readers of a conversation may see", () => {
  it("gives each bot the lowest level among the readers, and a room only when every reader sees it", () => {
    const ada = reader({ scout: "edit", ledger: "chat" }, ["r1", "r2"]), ben = reader({ scout: "chat", ledger: "view" }, ["r1"]);
    expect(reachTokens([ada, ben], ["scout", "ledger", "hidden"], ["r1", "r2"])).toEqual(["b:ledger:view", "b:scout:chat", "b:scout:view", "g:r1"]);
  });
});

describe("the readers of a conversation", () => {
  const sees = (email: string) => ({ ...reader(email === "ada" ? { scout: "chat" } : { scout: "edit", ledger: "view" }, email === "ada" ? ["r1"] : ["r1", "r2"]), thread: (id: string) => (email === "ada" ? ["sales"] : ["sales", "money"]).includes(id) });

  it("gives what every reader may see, wide with no reader, and nothing when grants cannot be read", () => {
    expect(readersReach(["ada", "ben"], sees, ["scout", "ledger"], ["r1", "r2"])).toEqual(["b:scout:chat", "b:scout:view", "g:r1"]);
    expect(readersReach([], sees, ["scout"], ["r1"])).toBe("wide");
    expect(readersReach(null, sees, ["scout"], ["r1"])).toBeNull();
  });

  it("lets a turn read another conversation only when every reader may read it", () => {
    expect(readersFrom("here", ["ada", "ben"], sees)("sales")).toBe(true);
    expect(readersFrom("here", ["ada", "ben"], sees)("money"), "ben may read it, ada may not").toBe(false);
    expect(readersFrom("here", ["ada"], sees)("here"), "the conversation itself").toBe(true);
    expect(readersFrom("here", [], sees)("money")).toBe(true);
    expect(readersFrom("here", null, sees)("sales"), "grants that cannot be read").toBe(false);
    expect(readersFrom("here", null, sees)("here")).toBe(true);
  });
});

describe("whether access became less", () => {
  const chat: Reach = ["b:scout:chat", "b:scout:view", "g:r1"];
  it("is true for a first member with a grant, a lower level, a hidden bot or room, and grants that cannot be read", () => {
    expect(narrower("wide", chat)).toBe(true);
    expect(narrower(chat, ["b:scout:view", "g:r1"])).toBe(true);
    expect(narrower(chat, ["b:scout:chat", "b:scout:view"])).toBe(true);
    expect(narrower(chat, null)).toBe(true);
    expect(narrower("wide", null)).toBe(true);
  });

  it("is false when access stays the same or grows", () => {
    expect(narrower(chat, chat)).toBe(false);
    expect(narrower(chat, [...chat, "b:scout:edit", "b:ledger:view"])).toBe(false);
    expect(narrower(chat, "wide")).toBe(false);
    expect(narrower(null, chat)).toBe(false);
    expect(narrower(null, null)).toBe(false);
    expect(narrower("wide", "wide")).toBe(false);
  });
});

describe("turns when access changes", () => {
  function setup(reach: Record<string, Reach>, running: RunningTurn[] = [], file: string | null = join(dir, "turn-access.json")) {
    return createAccessTurns({ file, reachOf: (threadId) => (threadId in reach ? reach[threadId]! : "wide"), running: () => running, log: () => {} });
  }

  it("starts a new engine session only for the first turn after access became less, per bot", () => {
    const reach: Record<string, Reach> = { room: ["b:scout:chat", "b:scout:view", "g:r1"] };
    const turns = setup(reach);
    expect(turns.begin("room", "scout"), "a first member with a grant").toBe(true);
    expect(turns.begin("room", "scout")).toBe(false);
    reach.room = ["b:scout:view"];
    expect(turns.begin("room", "scout")).toBe(true);
    expect(turns.begin("room", "ledger"), "each bot keeps its own engine session").toBe(true);
    expect(turns.begin("room", "scout")).toBe(false);
    reach.room = ["b:scout:chat", "b:scout:view"];
    expect(turns.begin("room", "scout"), "more access keeps the session").toBe(false);
  });

  it("keeps the last reach across a restart, in a private file", () => {
    const reach: Record<string, Reach> = { chat: ["b:scout:chat", "b:scout:view"] };
    setup(reach).begin("chat", "scout");
    const file = join(dir, "turn-access.json");
    if (process.platform !== "win32") expect(statSync(file).mode & 0o077).toBe(0);
    expect(JSON.parse(readFileSync(file, "utf8")).turns).toEqual({ "chat scout": ["b:scout:chat", "b:scout:view"] });
    reach.chat = ["b:scout:view"];
    expect(setup(reach).begin("chat", "scout")).toBe(true);
  });

  it("counts every limited conversation as wide when the file cannot be read", () => {
    writeFileSync(join(dir, "turn-access.json"), "{ not json");
    expect(setup({ chat: [] }).begin("chat", "scout")).toBe(true);
  });

  it("stops a running turn whose access became less, and only that one", async () => {
    const reach: Record<string, Reach> = { a: ["b:scout:chat", "b:scout:view"], b: ["b:scout:chat", "b:scout:view"], c: "wide" };
    const stopped: string[] = [];
    const running: RunningTurn[] = ["a", "b", "c"].map((threadId) => ({ threadId, botId: "scout", stop: () => { stopped.push(threadId); } }));
    const turns = setup(reach, running);
    for (const threadId of ["a", "b", "c"]) turns.begin(threadId, "scout");
    reach.a = ["b:scout:view"];
    reach.b = [...(reach.b as string[]), "b:ledger:view"];
    reach.c = "wide";
    expect(await turns.changed()).toBe(1);
    expect(stopped).toEqual(["a"]);
    expect(turns.begin("a", "scout"), "and its next turn starts a new session").toBe(true);
  });

  it("stops a running turn when the grants become unreadable, and keeps going when one stop fails", async () => {
    const reach: Record<string, Reach> = { a: "wide", b: "wide" };
    const stopped: string[] = [];
    const turns = setup(reach, [
      { threadId: "a", botId: "scout", stop: () => { throw new Error("gone"); } },
      { threadId: "b", botId: "scout", stop: async () => { stopped.push("b"); } },
    ]);
    turns.begin("a", "scout"); turns.begin("b", "scout");
    reach.a = null; reach.b = null;
    expect(await turns.changed()).toBe(1);
    expect(stopped).toEqual(["b"]);
  });

  it("does nothing off a Team Cloud", async () => {
    const stopped: string[] = [];
    const turns = setup({ a: null }, [{ threadId: "a", botId: "scout", stop: () => { stopped.push("a"); } }], null);
    expect(turns.begin("a", "scout")).toBe(false);
    expect(await turns.changed()).toBe(0);
    expect(stopped).toEqual([]);
  });
});
