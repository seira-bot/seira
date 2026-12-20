import { describe, expect, it } from "vitest";

import { MENTION_PICKS_MAX, parseMentionPicks, resolveMentions, resolveRoomMentions, roomDepartments, roomTagAt, tagsWholeRoom } from "./room-mentions.ts";

const analyst = { id: "quill-analyst", name: "Quill", title: "Analyst" };
const chief = { id: "quill-chief", name: "quill", chiefOfStaff: true };
const scout = { id: "scout", name: "Scout" };
const room = [analyst, chief, scout];
const ids = (bots: Array<{ id: string }>) => bots.map((bot) => bot.id);

describe("resolveMentions", () => {
  it("reaches the picked bot among two that share a name, and only it", () => {
    expect(resolveMentions("@Quill can you check this?", room, [chief.id])).toEqual({ bots: [chief], ambiguous: [] });
    expect(resolveMentions("@Quill can you check this?", room, [analyst.id])).toEqual({ bots: [analyst], ambiguous: [] });
  });

  it("reaches both when both were picked, in the order the line names them", () => {
    expect(ids(resolveMentions("@Scout and @Quill", room, [chief.id, analyst.id]).bots)).toEqual([scout.id, analyst.id, chief.id]);
  });

  it("reports a typed name two bots share with both bots, instead of the first one", () => {
    const typed = resolveMentions("@quill can you check this?", room);
    expect(typed.ambiguous).toEqual([[analyst, chief]]);
    expect(typed.bots).toEqual([analyst, chief]);
  });

  it("reports a shared name once however often the line tags it", () => {
    expect(resolveMentions("@Quill, @QUILL and (@quill)", room).ambiguous).toEqual([[analyst, chief]]);
  });

  it("still resolves a name only one bot has, with or without a pick", () => {
    expect(resolveMentions("@Scout look", room)).toEqual({ bots: [scout], ambiguous: [] });
    expect(resolveMentions("@Scout look", room, [scout.id])).toEqual({ bots: [scout], ambiguous: [] });
  });

  it("never adds a picked bot the line does not tag, nor one archived", () => {
    expect(resolveMentions("@Scout look", room, [analyst.id])).toEqual({ bots: [scout], ambiguous: [] });
    expect(resolveMentions("no tags here", room, [analyst.id])).toEqual({ bots: [], ambiguous: [] });
    expect(resolveMentions("@Quill look", [analyst, { ...chief, hidden: true }])).toEqual({ bots: [analyst], ambiguous: [] });
  });

  it("lets a longer name win over a shared shorter one", () => {
    const junior = { id: "quill-jr", name: "Quill Jr" };
    expect(resolveMentions("@Quill Jr please", [...room, junior])).toEqual({ bots: [junior], ambiguous: [] });
  });

  it("keeps the shared mention boundaries", () => {
    expect(resolveMentions("mail quill@Quill.dev or /@Quill", room)).toEqual({ bots: [], ambiguous: [] });
    expect(resolveMentions("@Quillo is someone else", room)).toEqual({ bots: [], ambiguous: [] });
    expect(resolveMentions("İ **@Scout**", room).bots).toEqual([scout]);
  });

  it("reads @everyone as no bot's name", () => {
    expect(resolveMentions("@everyone hello", room)).toEqual({ bots: [], ambiguous: [] });
  });
});

describe("parseMentionPicks", () => {
  it("takes a short list of ids and drops repeats", () => {
    expect(parseMentionPicks(undefined)).toBeUndefined();
    expect(parseMentionPicks(null)).toBeUndefined();
    expect(parseMentionPicks([])).toEqual([]);
    expect(parseMentionPicks(["a-1", "b_2", "a-1"])).toEqual(["a-1", "b_2"]);
  });

  it("refuses anything else", () => {
    expect(parseMentionPicks("a-1")).toBeNull();
    expect(parseMentionPicks([1])).toBeNull();
    expect(parseMentionPicks(["has space"])).toBeNull();
    expect(parseMentionPicks(["x".repeat(129)])).toBeNull();
    expect(parseMentionPicks(Array.from({ length: MENTION_PICKS_MAX + 1 }, (_, i) => `bot-${i}`))).toBeNull();
    expect(parseMentionPicks(Array.from({ length: MENTION_PICKS_MAX }, (_, i) => `bot-${i}`))).toHaveLength(MENTION_PICKS_MAX);
  });
});

describe("whole-room tags", () => {
  it("reads @everyone, @room and @all as a tag of the whole room", () => {
    expect(roomTagAt("everyone hi")).toBe(8);
    expect(roomTagAt("Room, hi")).toBe(4);
    expect(roomTagAt("all")).toBe(3);
    expect(roomTagAt("roomy hi")).toBeUndefined();
    expect(roomTagAt("allison")).toBeUndefined();
    expect(tagsWholeRoom("thanks @room")).toBe(true);
    expect(tagsWholeRoom("me@room.example `x`")).toBe(false);
  });

  it("gives the tag to a member whose name it starts", () => {
    expect(roomTagAt("All Hands hi", ["All Hands"])).toBeUndefined();
    expect(roomTagAt("all hi", ["All Hands"])).toBe(3);
    expect(roomTagAt("room hi", ["Room"])).toBeUndefined();
    expect(roomTagAt("room hi", ["Ro"])).toBe(4);
  });
});

describe("department tags", () => {
  const atlas = { id: "atlas", name: "Atlas", section: "Operations" };
  const milind = { id: "milind", name: "Milind", section: " Operations " };
  const quill = { id: "quill", name: "Quill", section: "Writing" };
  const pepper = { id: "pepper", name: "Pepper" };
  const archived = { id: "old", name: "Old", section: "Operations", hidden: true };
  const crew = [atlas, milind, quill, pepper, archived];

  it("lists each named department of the room's active members, with those members", () => {
    expect(roomDepartments(crew).map(({ name, members }) => [name, ids(members)])).toEqual([
      ["Operations", ["atlas", "milind"]],
      ["Writing", ["quill"]],
    ]);
  });

  it("reaches only the active members of a tagged department in the room", () => {
    expect(ids(resolveRoomMentions("@operations check the deploy", crew).departmentMembers)).toEqual(["atlas", "milind"]);
    expect(ids(resolveRoomMentions("@Writing and @Pepper", crew).departmentMembers)).toEqual(["quill"]);
    expect(ids(resolveRoomMentions("@Writing and @Pepper", crew).bots)).toEqual(["pepper"]);
    expect(resolveRoomMentions("@Operationsx and me@Operations", crew).departmentMembers).toEqual([]);
  });

  it("is no tag when a member or a reserved tag has its name", () => {
    const named = [...crew, { id: "ops-bot", name: "operations" }];
    expect(roomDepartments(named).map(({ name }) => name)).toEqual(["Writing"]);
    expect(ids(resolveRoomMentions("@Operations hi", named).bots)).toEqual(["ops-bot"]);
    for (const reserved of ["Room", "all", "Everyone", "you", "Devs"]) {
      expect(roomDepartments([{ id: "a", name: "A", section: reserved }]), reserved).toEqual([]);
    }
  });

  it("wins over a shorter member name, and loses to a longer one", () => {
    const ops = { id: "ops", name: "Ops" };
    const team = [{ id: "a", name: "A", section: "Ops Team" }, ops];
    expect(resolveRoomMentions("@Ops Team hi", team)).toMatchObject({ bots: [], departmentMembers: [team[0]] });
    const lead = { id: "lead", name: "Ops Team Lead" };
    expect(resolveRoomMentions("@Ops Team Lead hi", [...team, lead])).toMatchObject({ bots: [lead], departmentMembers: [] });
  });

  it("keeps a department named like the start of a room tag from waking the whole room", () => {
    const hands = [{ id: "a", name: "A", section: "All Hands" }, pepper];
    expect(resolveRoomMentions("@All Hands hi", hands)).toMatchObject({ wholeRoom: false, departmentMembers: [hands[0]] });
    expect(resolveRoomMentions("@all hi", hands).wholeRoom).toBe(true);
  });
});
