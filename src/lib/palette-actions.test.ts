import { describe, expect, it, vi } from "vitest";
import { clearToast, getPowerToast } from "./power";
import { fullContext } from "@/components/settings/settings-index";
import { fullFacts, makeBot, makeRoom } from "@/testing/palette-fixtures";
import { readInterfaceMode, setInterfaceMode } from "./interface-mode-core";
import { SHORTCUT_GROUPS } from "./keyboard-shortcuts";
import { actionKeys, actionState, labelOf, PALETTE_ACTIONS, paletteActionItems, type ActionState } from "./palette-actions";
import { buildPaletteSections } from "./palette-model";
import { goToItems, type PaletteFacts } from "./palette-places";

const bot = { id: "meti", name: "Meti", threadId: "meti-main", yourAccess: "edit" as const };

const stateOf = (over: Partial<ActionState> = {}, facts: PaletteFacts = fullFacts()): ActionState => ({
  ...actionState({ facts, advanced: true, view: "chat", bot, group: null, inviteUrl: "https://cloud.example/team/t/invite", mcpAllowed: true, sidebarToggles: true }),
  mac: false,
  dark: false,
  ...over,
});

const action = (id: string) => PALETTE_ACTIONS.find((one) => one.id === id)!;
const shortcut = (id: string) => SHORTCUT_GROUPS.flatMap((group) => group.items).find((item) => item.id === id)!;

const SHORTCUT_OF_ACTION: Record<string, string> = {
  "new-bot": "new-bot",
  "new-thread": "new-thread",
  "new-todo": "board-new-todo",
  find: "find-conversation",
  shortcuts: "shortcuts-cheat-sheet",
  "open-settings": "open-settings",
  "toggle-sidebar": "toggle-sidebar",
};

describe("the keys of an action", () => {
  it("come from SHORTCUT_GROUPS, and every action with a shortcut shows it in the desktop app", () => {
    const state = stateOf({ view: "board" });
    for (const [actionId, shortcutId] of Object.entries(SHORTCUT_OF_ACTION)) {
      expect(action(actionId).keys, actionId).toBe(shortcut(shortcutId));
      expect(actionKeys(action(actionId), state), actionId).toEqual(shortcut(shortcutId).winKeys);
    }
  });

  it("show Ctrl+N, Ctrl+Shift+N and Ctrl+, in the desktop app only", () => {
    const desktop = stateOf({ desktopApp: true });
    const web = stateOf({ desktopApp: false }, fullFacts({ settings: fullContext({ desktop: false }) }));
    expect(actionKeys(action("new-bot"), desktop)).toEqual(["Ctrl", "N"]);
    expect(actionKeys(action("new-thread"), desktop)).toEqual(["Ctrl", "Shift", "N"]);
    expect(actionKeys(action("open-settings"), desktop)).toEqual(["Ctrl", ","]);
    for (const id of ["new-bot", "new-thread", "open-settings"]) expect(actionKeys(action(id), web), id).toBeNull();
    expect(actionKeys(action("find"), web)).toEqual(["Ctrl", "F"]);
  });

  it("show no key at all on a phone browser, and still show them in a narrow desktop window", () => {
    const phoneWeb = stateOf({ desktopApp: false }, fullFacts({ phone: true, settings: fullContext({ desktop: false }) }));
    for (const one of PALETTE_ACTIONS) expect(actionKeys(one, { ...phoneWeb, view: "board" }), one.id).toBeNull();
    const narrowDesktop = stateOf({ desktopApp: true }, fullFacts({ phone: true }));
    expect(actionKeys(action("new-bot"), narrowDesktop)).toEqual(["Ctrl", "N"]);
  });

  it("show ⌘ instead of Ctrl on a Mac", () => {
    const mac = stateOf({ desktopApp: true, mac: true });
    expect(actionKeys(action("new-bot"), mac)).toEqual(["⌘", "N"]);
    expect(actionKeys(action("new-thread"), mac)).toEqual(["⌘", "⇧", "N"]);
    expect(actionKeys(action("open-settings"), mac)).toEqual(["⌘", ","]);
  });

  it("show N for New todo on the Board and no key elsewhere", () => {
    expect(actionKeys(action("new-todo"), stateOf({ view: "board" }))).toEqual(["N"]);
    expect(actionKeys(action("new-todo"), stateOf({ view: "chat" }))).toBeNull();
    expect(actionKeys(action("new-todo"), stateOf({ view: "routines" }))).toBeNull();
  });
});

describe("who sees which action", () => {
  const ids = (state: ActionState) => paletteActionItems(state).map((item) => item.action.id);

  it("hides New thread from a view-only bot and when no bot is open", () => {
    expect(ids(stateOf())).toContain("new-thread");
    expect(ids(stateOf({ bot: { ...bot, yourAccess: "view" } }))).not.toContain("new-thread");
    expect(ids(stateOf({ bot: null }))).not.toContain("new-thread");
  });

  it("follows the facts of the screens", () => {
    const limited = stateOf({ inviteUrl: null, sidebarToggles: false }, fullFacts({ canAddBots: false, teamInvite: false, workflows: false, phone: true, settings: fullContext({ client: true }) }));
    const shown = ids(limited);
    for (const id of ["new-bot", "invite", "new-workflow", "pair-phone", "toggle-sidebar"]) expect(shown, id).not.toContain(id);
    expect(ids(stateOf({ mcpAllowed: false }))).not.toContain("add-mcp");
    expect(ids(stateOf())).toEqual(expect.arrayContaining(["new-bot", "invite", "new-workflow", "pair-phone", "toggle-sidebar"]));
  });

  it("offers Collapse the sidebar, and its key, only while the sidebar takes it", () => {
    expect(ids(stateOf())).toContain("toggle-sidebar");
    expect(actionKeys(action("toggle-sidebar"), stateOf())).not.toBeNull();
    expect(ids(stateOf({ sidebarToggles: false }))).not.toContain("toggle-sidebar");
  });

  it("shows New thread in a room this person can write in, named after the room, and starts a room thread", () => {
    const room = { id: "launch", threadId: "launch-main", name: "Launch", canWrite: true };
    const state = stateOf({ bot: null, group: room });
    expect(ids(state)).toContain("new-thread");
    expect(labelOf(action("new-thread"), state)).toBe("New thread in Launch");
    const dispatch = vi.fn();
    action("new-thread").run(dispatch, state);
    expect(dispatch.mock.calls).toEqual([[{ type: "newGroupTask", groupId: "launch" }]]);
    expect(ids(stateOf({ bot: null, group: { ...room, canWrite: false } }))).not.toContain("new-thread");
  });

  it("still starts a bot thread with New thread in a 1:1 chat", () => {
    const dispatch = vi.fn();
    action("new-thread").run(dispatch, stateOf());
    expect(dispatch.mock.calls).toEqual([[{ type: "newTask", botId: "meti" }]]);
  });

  it("suggests New thread in a room with nothing typed", () => {
    const state = stateOf({ bot: null, group: { id: "launch", threadId: "launch-main", name: "Launch", canWrite: true } });
    const sections = buildPaletteSections({
      query: "", bots: [], groups: [makeRoom("launch", "Launch")], actions: paletteActionItems(state), boards: [], boardWords: [], goTo: goToItems(fullFacts()),
      messageHits: [], recent: [], onScreenThread: null,
    });
    expect(sections.flatMap((section) => section.rows.map((row) => row.id))).toContain("action:new-thread");
  });

  it("offers Find in conversation only on a chat", () => {
    expect(ids(stateOf())).toContain("find");
    expect(ids(stateOf({ view: "board" }))).not.toContain("find");
    expect(ids(stateOf({ bot: null }))).not.toContain("find");
    expect(ids(stateOf({ bot: null, group: { id: "g", threadId: "g-main", name: "Launch", canWrite: true } }))).toContain("find");
  });

  it("restores Panel when you undo a switch to Simple", () => {
    const initial = readInterfaceMode();
    try {
      setInterfaceMode("panel");
      action("view-simple").run(() => {}, stateOf());
      expect(readInterfaceMode()).toBe("simple");
      getPowerToast()!.actions[0]!.run();
      expect(readInterfaceMode()).toBe("panel");
    } finally {
      clearToast();
      setInterfaceMode(initial);
    }
  });

  it("names one row per view and marks the view you are in, and names New thread after the bot", () => {
    const items = paletteActionItems(stateOf({ previousMode: "panel" })).filter((item) => item.action.section === "views");
    expect(items.map((item) => [item.label, item.value])).toEqual([
      ["View: Simple", null], ["View: Advanced", null], ["View: Panel", "Current"], ["Compare views…", null],
    ]);
    expect(labelOf(action("new-thread"), stateOf())).toBe("New thread with Meti");
  });

  it("opens Settings › Appearance › View from Compare views…", () => {
    const dispatch = vi.fn();
    action("compare-views").run(dispatch, stateOf());
    expect(dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "appearance", anchor: "view" });
  });

  it("gives every action a name from the locale", () => {
    for (const item of paletteActionItems(stateOf())) expect(item.label, item.action.id).not.toMatch(/^[a-z]+\.[A-Za-z.-]+$/);
  });
});

describe("ranking of the actions", () => {
  const state = stateOf();
  const input = (query: string) => ({
    query, bots: [makeBot("meti", "Meti")], groups: [makeRoom("launch", "Launch")], actions: paletteActionItems(state), boards: [], boardWords: [], goTo: goToItems(fullFacts()),
    messageHits: [], recent: [], onScreenThread: null,
  });
  const top = (query: string) => buildPaletteSections(input(query))[0]?.rows[0]?.id;

  it("puts Switch theme first for dark", () => {
    expect(top("dark")).toBe("action:switch-theme");
    expect(top("dark mode")).toBe("action:switch-theme");
  });

  it("puts the Pair a phone action first for pair phone", () => {
    const sections = buildPaletteSections(input("pair phone"));
    expect(sections[0]!.id).toBe("actions");
    expect(sections[0]!.rows[0]!.id).toBe("action:pair-phone");
  });

  it("leaves the pages in front for their own names", () => {
    expect(top("kanban")).toBe("place:sidebar.board");
    expect(top("bord")).toBe("place:sidebar.board");
    expect(top("theme")).toBe("setting:theme");
  });

  const viewRows = ["action:view-simple", "action:view-advanced", "action:view-panel", "action:compare-views"];
  const firstRows = (query: string, count: number) => buildPaletteSections(input(query)).flatMap((section) => section.rows).slice(0, count).map((row) => row.id);

  it("puts View: Panel first for panel, and only that view row", () => {
    for (const query of ["panel", "Panel", "panels", "three panes", "columns", "panel view"]) {
      const sections = buildPaletteSections(input(query));
      expect(sections[0]!.id, query).toBe("views");
      expect(sections[0]!.rows.map((row) => row.id), query).toEqual(["action:view-panel"]);
    }
  });

  it("lists all four view rows first for view, layout, mode and interface", () => {
    for (const query of ["view", "views", "layout", "mode", "interface", "change view"]) expect(firstRows(query, 4), query).toEqual(viewRows);
  });

  it("still finds Simple with easy and Advanced with expert", () => {
    expect(top("easy")).toBe("action:view-simple");
    expect(top("simple")).toBe("action:view-simple");
    expect(top("expert")).toBe("action:view-advanced");
    expect(top("advanced mode")).toBe("action:view-advanced");
  });

  it("lists the view rows under the > prefix once a word follows it", () => {
    expect(buildPaletteSections(input(">panel")).map((section) => section.id)).toContain("views");
  });

  it("caps the section at five rows", () => {
    expect(buildPaletteSections(input("new")).find((section) => section.id === "actions")!.rows.length).toBeLessThanOrEqual(5);
  });
});
