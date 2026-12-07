import { describe, expect, it } from "vitest";

import { memberBot, VisibleSet, type ResolvedGrant, type Viewer } from "./bot-visibility.ts";

const ADA: Viewer = { kind: "member", email: "ada@acme.test" };

const bots = [
  { id: "sales", threadId: "t-sales", section: "Sales" },
  { id: "sales-2", threadId: "t-sales-2", section: "Sales" },
  { id: "fin", threadId: "t-fin", section: "Finance" },
  { id: "fin-2", threadId: "t-fin-2", section: "Finance" },
  { id: "closed", threadId: "t-closed", section: "Finance", visibility: "admins" as const },
  { id: "chief", threadId: "t-chief" },
];
const groups = [
  { id: "room-fin", threadId: "t-room-fin", memberIds: ["fin", "fin-2"], section: "Finance" },
  { id: "room-sales", threadId: "t-room-sales", memberIds: ["sales"], section: "Sales" },
  { id: "room-mixed", threadId: "t-room-mixed", memberIds: ["sales", "fin"], section: "Sales" },
  { id: "room-other", threadId: "t-room-other", memberIds: ["fin", "fin-2"], section: "Legal" },
  { id: "dm-fin", threadId: "t-dm-fin", memberIds: ["fin"], dm: true },
];

type Items = Record<string, "view" | "chat">;
const grantOf = (departments: Items, botItems: Items = {}): ResolvedGrant => ({ departments: new Map(Object.entries(departments)), bots: new Map(Object.entries(botItems)) });
const seenBy = (grant: ResolvedGrant) => {
  const visible = new VisibleSet(bots, groups, ADA, undefined, undefined, grant);
  return { visible, ids: bots.filter((bot) => visible.bot(bot.id)).map((bot) => bot.id) };
};

describe("a member with a bot grant", () => {
  it("sees a bot only when its department or its id is in the grant (AC-04)", () => {
    expect(seenBy(grantOf({}, { fin: "chat" })).ids).toEqual(["fin"]);
    expect(seenBy(grantOf({ Sales: "chat" }, { fin: "chat" })).ids).toEqual(["sales", "sales-2", "fin"]);
    expect(seenBy(grantOf({ Finance: "view" })).ids).toEqual(["fin", "fin-2"]);
    expect(seenBy(grantOf({}, { chief: "chat" })).ids).toEqual(["chief"]);
  });

  it("does not see a granted bot whose audience refuses them (AC-05)", () => {
    const { ids, visible } = seenBy(grantOf({ Finance: "chat" }, { closed: "chat" }));
    expect(ids).toEqual(["fin", "fin-2"]);
    expect(visible.level("closed")).toBe("none");
    const listed = new VisibleSet(bots.map((bot) => (bot.id === "closed" ? { ...bot, visibility: { people: ["ada@acme.test"] } } : bot)), groups, ADA, undefined, undefined, grantOf({}, { closed: "chat" }));
    expect(listed.bot("closed")).toBe(true);
  });

  it("gives the level of the grant, and the higher one when a department and the bot both name it (AC-09)", () => {
    const { visible } = seenBy(grantOf({ Finance: "view", Sales: "chat" }, { fin: "chat", sales: "view", chief: "view" }));
    expect(visible.level("fin")).toBe("chat");
    expect(visible.level("fin-2")).toBe("view");
    expect(visible.level("sales")).toBe("chat");
    expect(visible.level("sales-2")).toBe("chat");
    expect(visible.level("chief")).toBe("view");
    expect(visible.level("closed")).toBe("none");
  });

  it("is leveled only when some item says view, and never gives edit", () => {
    expect(seenBy(grantOf({ Sales: "chat" }, { fin: "chat" })).visible.leveled).toBe(false);
    expect(seenBy(grantOf({ Sales: "chat" }, { fin: "view" })).visible.leveled).toBe(true);
    expect(seenBy(grantOf({ Sales: "view" })).visible.leveled).toBe(true);
    expect(new VisibleSet(bots, groups, ADA).leveled).toBe(false);
    expect(new VisibleSet(bots, groups, ADA, undefined, { of: () => undefined, person: null }).leveled).toBe(true);
    const { visible } = seenBy(grantOf({ Sales: "chat" }, { fin: "chat" }));
    expect(bots.every((bot) => visible.level(bot.id) !== "edit")).toBe(true);
  });

  it("sees a room when its department is granted, or every bot in it is granted by id", () => {
    const rooms = (grant: ResolvedGrant) => { const { visible } = seenBy(grant); return groups.filter((group) => visible.group(group.id)).map((group) => group.id); };
    expect(rooms(grantOf({ Finance: "chat" }))).toEqual(["room-fin", "dm-fin"]);
    expect(rooms(grantOf({}, { fin: "chat", "fin-2": "view" }))).toEqual(["room-fin", "room-other", "dm-fin"]);
    expect(rooms(grantOf({}, { fin: "chat" }))).toEqual(["dm-fin"]);
    expect(rooms(grantOf({ Sales: "chat" }, { fin: "chat" }))).toEqual(["room-sales", "room-mixed", "dm-fin"]);
    expect(rooms(grantOf({ Sales: "chat" }, { "fin-2": "chat" }))).toEqual(["room-sales"]);
  });

  it("lists the granted departments and the departments of the bots it sees", () => {
    const { visible } = seenBy(grantOf({ Sales: "chat" }, { fin: "view", closed: "chat" }));
    expect(visible.sections(["Sales", "Finance", "Legal"])).toEqual(["Sales", "Finance"]);
    expect(visible.departmentAllowed("Finance")).toBe(true);
    expect(visible.departmentAllowed("Legal")).toBe(false);
    expect(visible.limitedToDepartments).toBe(true);
    expect(seenBy(grantOf({}, {})).visible.sections(["Sales"])).toEqual([]);
  });

  it("tells a view grant its level on the bot, without the audience or the access list (AC-08)", () => {
    const { visible } = seenBy(grantOf({ Sales: "chat" }, { closed: "view", fin: "view" }));
    const stored = { id: "fin", threadId: "t-fin", section: "Finance", visibility: { people: ["ada@acme.test"] }, access: { everyone: "none", people: {} } };
    expect(memberBot(stored, visible)).toEqual({ id: "fin", threadId: "t-fin", section: "Finance", yourAccess: "view" });
    expect(memberBot({ id: "sales", threadId: "t-sales", section: "Sales" }, visible)).toMatchObject({ yourAccess: "chat" });
  });

  it("sends no level to a member whose grant has no view item", () => {
    const { visible } = seenBy(grantOf({ Sales: "chat" }));
    expect(memberBot({ id: "sales", threadId: "t-sales", section: "Sales" }, visible)).not.toHaveProperty("yourAccess");
  });
});

describe("a member with a grant on a Team Cloud", () => {
  const editor = { visibility: { people: ["ada@acme.test"] }, access: { everyone: "none", people: { "ada@acme.test": "edit" } } };
  const seira = { id: "ada-seira", threadId: "t-ada", defaultBot: { person: "Ada@acme.test" }, ...editor };
  const theirs = { id: "bob-seira", threadId: "t-bob", defaultBot: { person: "bob@acme.test" } };
  const teamBots = [...bots, seira, theirs];
  const teamGroups = [...groups, { id: "room-own", threadId: "t-room-own", memberIds: ["fin", "ada-seira"], section: "Finance" }];
  const audiences = { of: () => undefined, person: "p_ada" };
  const on = (viewer: Viewer, grant: ResolvedGrant | null, shared: Record<string, object> = {}) =>
    new VisibleSet(teamBots.map((bot) => (bot.id in shared ? { ...bot, ...shared[bot.id] } : bot)), teamGroups, viewer, undefined, audiences, grant);

  it("keeps their own Seira at its own level and hides another member's (AC-08)", () => {
    const visible = on(ADA, grantOf({ Finance: "view" }));
    expect(teamBots.filter((bot) => visible.bot(bot.id)).map((bot) => bot.id)).toEqual(["fin", "fin-2", "ada-seira"]);
    expect(visible.level("ada-seira")).toBe("edit");
    expect(visible.bot("bob-seira")).toBe(false);
  });

  it("shows an admin the same bots and rooms with or without a grant (AC-04)", () => {
    const admin: Viewer = { kind: "all", email: "adm@acme.test" };
    const all = (visible: VisibleSet) => [teamBots.filter((bot) => visible.bot(bot.id)).map((bot) => bot.id), teamGroups.filter((group) => visible.group(group.id)).map((group) => group.id)];
    expect(all(on(admin, grantOf({ Finance: "view" })))).toEqual(all(on(admin, null)));
  });

  it("caps a bot at view when the grant says view and the sharing gives more (AC-06)", () => {
    const visible = on(ADA, grantOf({ Finance: "view" }, { "fin-2": "chat" }), { fin: editor });
    expect(visible.level("fin")).toBe("view");
    expect(visible.level("fin-2")).toBe("chat");
  });

  it("keeps the level of the sharing when the grant says chat (AC-07)", () => {
    const edit = on(ADA, grantOf({ Finance: "chat" }), { fin: editor });
    expect(edit.level("fin")).toBe("edit");
    expect(edit.level("fin-2")).toBe("chat");
  });

  it("counts their own Seira as named when a room checks the grant", () => {
    expect(on(ADA, grantOf({}, { fin: "chat" })).group("room-own")).toBe(true);
    expect(on(ADA, grantOf({}, { "fin-2": "chat" })).group("room-own")).toBe(false);
  });
});

describe("a file that a hidden conversation uses (AC-33)", () => {
  const visible = () => seenBy(grantOf({ Sales: "chat" })).visible;

  it("is refused to a limited member when any conversation that refers to it is hidden from them", () => {
    expect(visible().attachment("file.png", () => ["t-fin"])).toBe(false);
    expect(visible().attachment("file.png", () => ["t-sales", "t-fin"])).toBe(false);
  });

  it("is served when every conversation that refers to it is theirs, and when none refers to it", () => {
    expect(visible().attachment("file.png", () => ["t-sales", "t-sales-2"])).toBe(true);
    expect(visible().attachment("file.png", () => [])).toBe(true);
  });

  it("is still served to a member with no grant", () => {
    expect(new VisibleSet(bots, groups, ADA).attachment("file.png", () => ["t-sales", "t-fin"])).toBe(true);
  });
});
