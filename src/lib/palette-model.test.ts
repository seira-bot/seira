import { describe, expect, it } from "vitest";
import { fullContext } from "@/components/settings/settings-index";
import { fullFacts, makeBot, makeRoom } from "@/testing/palette-fixtures";
import type { SearchHit } from "@/lib/search-hit";
import { buildPaletteSections, SECTION_CAPS } from "./palette-model";
import { PALETTE_ACTIONS, type PaletteActionItem } from "./palette-actions";
import { goToItems } from "./palette-places";
import type { WhiteboardSummary } from "../../shared/whiteboard";

const meti = makeBot("meti", "Meti", [{ threadId: "meti-t1", title: "Quarterly plan", updatedAt: 50 }]);
const atlas = makeBot("atlas", "Atlas", [{ threadId: "atlas-t1", title: "Export notes", updatedAt: 40 }, { threadId: "atlas-t2", title: "Old notes", updatedAt: 10 }]);
const shelby = makeBot("shelby", "Shelby", [{ threadId: "shelby-t1", title: "Board review", updatedAt: 30 }]);
const launch = makeRoom("launch", "Launch");
const bots = [meti, atlas, shelby];
const groups = [launch];
const items = goToItems(fullFacts());

const hit = (messageId: string): SearchHit => ({ name: "Atlas", threadId: "atlas-t1", messageId, role: "user", kind: "text", at: 1, snippet: "a board here", matchStart: 2, matchLength: 5, onActivePath: false });

const sections = (query: string, over: Partial<Parameters<typeof buildPaletteSections>[0]> = {}) =>
  buildPaletteSections({ query, bots, groups, actions: [], boards: [], boardWords: [], goTo: items, messageHits: [], recent: [], onScreenThread: null, ...over });
const first = (query: string) => sections(query)[0]?.rows[0]?.id;

const EXPECTED: Array<[string, string]> = [
  ["bord", "place:sidebar.board"],
  ["mti", "bot:meti"],
  ["setings", "place:sidebar.settings"],
  ["kanban", "place:sidebar.board"],
  ["inbox", "place:sidebar.inbox"],
  ["automations", "place:sidebar.automations"],
  ["files", "place:sidebar.files"],
  ["apps", "place:sidebar.apps"],
  ["published", "place:sidebar.published-apps"],
  ["team map", "place:page.team-map"],
  ["pair phone", "setting:pair"],
  ["dark mode", "setting:light-dark"],
  ["theme", "setting:theme"],
  ["language", "setting:language"],
  ["updates", "setting:updates"],
  ["shortcuts", "setting:shortcuts"],
  ["vault", "setting:vault"],
  ["ollama", "setting:providers"],
  ["text size", "setting:text-size"],
  ["start fresh", "place:chat.start-fresh"],
  ["atl", "bot:atlas"],
  ["quarter", "thread:meti-t1"],
  ["launch", "room:launch"],
];

describe("the sections of the palette", () => {
  it.each(EXPECTED)("%s puts %s first", (query, id) => {
    expect(first(query)).toBe(id);
  });

  it("covers twenty queries", () => {
    expect(EXPECTED.length).toBeGreaterThanOrEqual(20);
  });

  it("with nothing typed lists recent threads, then bots, then group chats, as before", () => {
    const empty = sections("");
    expect(empty.map((section) => section.id)).toEqual(["recent", "bots", "rooms"]);
    expect(empty[0]!.rows.map((row) => row.id)).toEqual(["thread:meti-t1", "thread:atlas-t1", "thread:shelby-t1", "thread:atlas-t2"]);
    expect(empty[1]!.rows.map((row) => row.id)).toEqual(["bot:meti", "bot:atlas", "bot:shelby"]);
    expect(empty[2]!.rows.map((row) => row.id)).toEqual(["room:launch"]);
  });

  it("orders the sections by their best match and keeps Go to, bots, threads on a tie", () => {
    expect(sections("board").map((section) => section.id)).toEqual(["goto", "threads"]);
    expect(sections("atlas")[0]!.id).toBe("people");
    const tie = buildPaletteSections({
      query: "zed", bots: [makeBot("b", "Zed", [{ threadId: "t", title: "Zed notes" }])], groups: [makeRoom("r", "Zed room")],
      actions: [], boards: [], boardWords: [], goTo: [{ id: "place:zed", name: "Zed", target: { type: "page", id: "sidebar.board" } }], messageHits: [], recent: [], onScreenThread: null,
    });
    expect(tie.map((section) => section.id)).toEqual(["goto", "people", "threads"]);
  });

  it("shows a place inside a page with the page name and keeps the page row first", () => {
    const rows = sections("automations")[0]!.rows.map((row) => row.id);
    expect(rows[0]).toBe("place:sidebar.automations");
    const path = (id: string) => items.find((item) => item.id === id)?.path;
    expect(path("place:automations.list")).toBe("Automations → List");
    expect(path("place:automations.new")).toBe("Automations → New");
    expect(path("place:sidebar.automations")).toBeUndefined();
    expect(path("place:sidebar.settings")).toBeUndefined();
  });

  it("puts a bot above a page that only contains its name", () => {
    expect(first("meti")).toBe("bot:meti");
  });

  it("puts the messages of the server last", () => {
    const all = sections("board", { messageHits: [hit("m1"), hit("m2")] });
    expect(all.at(-1)!.id).toBe("messages");
    expect(all.at(-1)!.rows.map((row) => row.id)).toEqual(["message:atlas-t1:m1", "message:atlas-t1:m2"]);
  });

  it("drops a Go to row whose label is the label of an action, so the list shows it once", () => {
    const twin = items.find((item) => (item.path ?? item.name) === "New group chat");
    expect(twin).toBeDefined();
    const action = PALETTE_ACTIONS.find((one) => one.id === "new-group")!;
    const newGroup: PaletteActionItem = { id: "action:new-group", name: "New group chat", label: "New group chat", keysShown: null, action };
    const found = sections("new group", { actions: [newGroup] });
    const ids = found.flatMap((section) => section.rows.map((row) => row.id));
    expect(ids).toContain("action:new-group");
    expect(ids).not.toContain(twin!.id);
    expect(sections("new group").flatMap((section) => section.rows.map((row) => row.id))).toContain(twin!.id);
  });

  it("caps each section", () => {
    const many = Array.from({ length: 12 }, (_, i) => makeBot(`n${i}`, `Note ${i}`, [{ threadId: `nt${i}`, title: `Note thread ${i}` }]));
    const found = buildPaletteSections({ query: "note", bots: many, groups: [], actions: [], boards: [], boardWords: [], goTo: items, messageHits: [], recent: [], onScreenThread: null });
    expect(found.find((section) => section.id === "people")!.rows).toHaveLength(SECTION_CAPS.people);
    expect(found.find((section) => section.id === "threads")!.rows).toHaveLength(SECTION_CAPS.threads);
    expect(found.find((section) => section.id === "goto")!.rows.length).toBeLessThanOrEqual(SECTION_CAPS.goto);
  });

  it("puts rows picked lately first inside a tier", () => {
    const names = makeBot("x", "Note a");
    const others = makeBot("y", "Note b");
    const base = { query: "note", bots: [names, others], groups: [], actions: [], boards: [], boardWords: [], goTo: [], messageHits: [], onScreenThread: null };
    expect(buildPaletteSections({ ...base, recent: [] })[0]!.rows.map((row) => row.id)).toEqual(["bot:x", "bot:y"]);
    expect(buildPaletteSections({ ...base, recent: ["bot:y"] })[0]!.rows.map((row) => row.id)).toEqual(["bot:y", "bot:x"]);
  });

  it("dims nothing itself: an archived thread stays in the list with its flag", () => {
    const old = makeBot("o", "Orbit", [{ threadId: "ot", title: "Orbit plan", updatedAt: 5 }]);
    old.tasks![0]!.archivedAt = 9;
    const found = buildPaletteSections({ query: "orbit plan", bots: [old], groups: [], actions: [], boards: [], boardWords: [], goTo: [], messageHits: [], recent: [], onScreenThread: null });
    const row = found.find((section) => section.id === "threads")!.rows[0]!;
    expect(row.kind === "thread" && row.thread.archived).toBe(true);
  });

  it("shows no Go to row for a Settings page this client cannot open", () => {
    const client = goToItems(fullFacts({ settings: fullContext({ client: true }) }));
    expect(buildPaletteSections({ query: "pair a phone", bots: [], groups: [], actions: [], boards: [], boardWords: [], goTo: client, messageHits: [], recent: [], onScreenThread: null })
      .flatMap((section) => section.rows.map((row) => row.id))).not.toContain("setting:pair");
  });
});

describe("whiteboards in the palette", () => {
  const board = { id: "wb1", title: "Roadmap sketch" } as unknown as WhiteboardSummary;
  const boardWords = ["open", "whiteboard"];

  it("lists the boards first when nothing is typed", () => {
    const result = sections("", { boards: [board], boardWords });
    expect(result[0]?.id).toBe("whiteboards");
    expect(result[0]?.rows.map((row) => row.id)).toEqual(["board:wb1"]);
  });

  it("finds a board by its title", () => {
    const rows = sections("roadmap", { boards: [board], boardWords }).find((section) => section.id === "whiteboards")?.rows ?? [];
    expect(rows.map((row) => row.kind)).toEqual(["board"]);
  });

  it("lists the boards for a query that matches the open whiteboard words", () => {
    const rows = sections("whiteboard", { boards: [board], boardWords }).find((section) => section.id === "whiteboards")?.rows ?? [];
    expect(rows.map((row) => row.id)).toEqual(["board:wb1"]);
  });

  it("has no whiteboards section without boards", () => {
    expect(sections("", {}).some((section) => section.id === "whiteboards")).toBe(false);
    expect(sections("whiteboard", {}).some((section) => section.id === "whiteboards")).toBe(false);
  });
});

describe("speed", () => {
  it("builds the sections for a one-word query in under 50 ms with 500 threads and 100 bots", () => {
    const many = Array.from({ length: 100 }, (_, i) => makeBot(`bot${i}`, `Helper ${i}`, Array.from({ length: 5 }, (_, j) => ({ threadId: `t${i}-${j}`, title: `Thread number ${i} part ${j} about planning`, updatedAt: i * 10 + j }))));
    const run = () => buildPaletteSections({ query: "plan", bots: many, groups: [], actions: [], boards: [], boardWords: [], goTo: items, messageHits: [], recent: ["place:sidebar.board"], onScreenThread: null });
    run();
    const times = Array.from({ length: 9 }, () => {
      const start = performance.now();
      run();
      return performance.now() - start;
    }).sort((a, b) => a - b);
    expect(times[4]).toBeLessThan(50);
  });
});
