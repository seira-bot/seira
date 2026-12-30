import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { createBotMoves, MY_CLOUD_TEAM } from "./bot-moves.ts";
import { checkpointKey } from "./checkpoints.ts";
import { createClearHistory, type ClearHistoryDeps, type MayClear } from "./clear-history.ts";
import { DATA_DIR } from "./config.ts";
import type { ModelSelection } from "./contracts.ts";
import { createDeleteLeftovers } from "./host/delete-leftovers.ts";
import { deleteThreads, threadsReferencing } from "./message-db.ts";
import { createMoveFreeze } from "./move-freeze.ts";
import { Store, type BotRecord } from "./store.ts";

const DAY = 24 * 60 * 60 * 1000;
const S1 = "11111111-1111-4111-8111-111111111111";
const S2 = "22222222-2222-4222-8222-222222222222";
const upload = (n: number) => `0000000${n}-0000-4000-8000-000000000000.png`;
const selection = (): ModelSelection => ({ instanceId: "claude", model: "default" });
const outside = join(dirname(DATA_DIR), "clear-history-outside");
const claude = join(DATA_DIR, "engine-claude");

const put = (path: string, bytes = 10) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, Buffer.alloc(bytes, "x")); return path; };
const work = (botId: string, threadId: string, ...rest: string[]) => join(DATA_DIR, "task-workspaces", botId, threadId, ...rest);
const checkpoint = (botId: string, folder: string) => join(DATA_DIR, "checkpoints", botId, checkpointKey(folder), "pack");
const stored = (name: string) => existsSync(join(DATA_DIR, "attachments", name));

beforeEach(() => {
  rmSync(DATA_DIR, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
  mkdirSync(DATA_DIR, { recursive: true });
});

function fixture(over: Partial<ClearHistoryDeps> = {}) {
  const store = new Store(selection);
  const kept = new Set<string>();
  const running = new Set<string>();
  const warnings: string[] = [];
  const engineFolders = () => ({ claude: [claude], codex: [], pi: [] });
  createDeleteLeftovers({
    dataDir: DATA_DIR, store, threadsReferencing, keptAttachments: () => kept, engineFolders,
    deleteAttachment: (name) => rmSync(join(DATA_DIR, "attachments", name)),
    layers: { journalFile: (layer) => join(DATA_DIR, "memory-journal", `${layer}.ndjson`), forget: () => {} },
    warn: (line) => { warnings.push(line); },
  });
  const history = createClearHistory({
    dataDir: DATA_DIR, store, engineFolders, keptAttachments: () => kept,
    trash: (botId, threadIds) => store.trashTasks(botId, threadIds),
    warn: (line) => { warnings.push(line); },
    ...over,
  });
  const may: MayClear = (_botId, threadId) => (running.has(threadId) ? "running" : "yes");
  /** A conversation with a file of every kind that it keeps on disk. */
  const chat = (bot: BotRecord, title: string, options: { session?: string; uploads?: string[]; cwd?: string } = {}) => {
    const { threadId } = store.createTask(bot.id, title, true, undefined, undefined, undefined, undefined, options.cwd)!;
    store.appendMessage(threadId, { role: "user", kind: "text", text: [title, ...(options.uploads ?? []).map((name) => `![i](/api/attachments/${name})`)].join(" ") });
    for (const name of options.uploads ?? []) put(join(DATA_DIR, "attachments", name), 400);
    put(work(bot.id, threadId, "report.pdf"), 1000);
    put(checkpoint(bot.id, join(realpathSync(DATA_DIR), "task-workspaces", bot.id, threadId)), 40);
    put(join(DATA_DIR, "tool-results", threadId, "r.txt"), 300);
    put(join(DATA_DIR, "box-uploads", bot.id, threadId, "in.csv"), 20);
    if (options.session) {
      store.patchTask(bot.id, threadId, { resumeCursors: { claude: options.session } });
      put(join(claude, "projects", "-p", `${options.session}.jsonl`), 2000);
    }
    return threadId;
  };
  const ask = (botIds: string[], before = Date.now()) => ({ botIds, before, may });
  return { store, kept, running, warnings, history, chat, ask, may };
}
const bot = (store: Store, name: string) => store.createBot({ name }, { seedMessages: false });
const threadsOf = (store: Store, botId: string) => store.bot(botId)!.tasks!.map((task) => task.threadId);

describe("clear chat history", () => {
  it("removes a conversation's messages and every file it keeps, and says what it freed", async () => {
    const { store, history, chat, ask } = fixture();
    const scout = bot(store, "Scout");
    const thread = chat(scout, "Old", { session: S1, uploads: [upload(1)] });
    const skillsRead = put(join(DATA_DIR, "knowledge-activity", `${thread}.ndjson`), 50);

    const preview = await history.preview(ask([scout.id]));
    expect(preview).toMatchObject({ threads: 1, running: 0 });
    expect(preview.bytes).toBeGreaterThanOrEqual(1000 + 40 + 300 + 20 + 400 + 2000 + 50);
    expect(existsSync(work(scout.id, thread, "report.pdf"))).toBe(true);

    expect(await history.clear(ask([scout.id]))).toEqual({ cleared: 1, running: 0, filesLeft: 0, pending: 0, freedBytes: preview.bytes });
    expect(threadsOf(store, scout.id)).not.toContain(thread);
    expect(store.trashedThreads()).toEqual([]);
    expect(threadsReferencing("Old")).toEqual([]);
    for (const path of [work(scout.id, thread), dirname(checkpoint(scout.id, join(realpathSync(DATA_DIR), "task-workspaces", scout.id, thread))), join(DATA_DIR, "tool-results", thread),
      join(DATA_DIR, "box-uploads", scout.id, thread), join(DATA_DIR, "attachments", upload(1)), join(claude, "projects", "-p", `${S1}.jsonl`), skillsRead]) expect(existsSync(path), path).toBe(false);
    expect(new Store(selection).bot(scout.id)!.tasks!.map((task) => task.threadId)).not.toContain(thread);
  });

  it("keeps the bot, its folder, other bots, settings and everything else in the data folder", async () => {
    const { store, history, chat, ask } = fixture();
    const scout = bot(store, "Scout"), other = bot(store, "Other");
    chat(scout, "Old");
    const others = chat(other, "Theirs", { session: S2, uploads: [upload(2)] });
    const keptPaths = [join(DATA_DIR, "workspaces", scout.id, "MEMORY.md"), join(DATA_DIR, "workspaces", scout.id, "skills", "a", "SKILL.md"), join(DATA_DIR, "routines.json"),
      join(DATA_DIR, "config.json"), join(DATA_DIR, "secrets", "vault.json"), join(DATA_DIR, "workflows", "w.json"), join(DATA_DIR, "attachments", upload(9)),
      join(claude, "projects", "-p", "99999999-9999-4999-8999-999999999999.jsonl"), join(claude, "settings.json")].map((path) => put(path));
    await history.clear(ask([scout.id]));
    for (const path of [...keptPaths, work(other.id, others, "report.pdf"), join(claude, "projects", "-p", `${S2}.jsonl`), join(DATA_DIR, "attachments", upload(2))]) expect(existsSync(path), path).toBe(true);
    expect(store.bot(scout.id)).not.toBeNull();
    expect(store.bot(scout.id)!.tasks!.length).toBe(1);
    expect(threadsOf(store, other.id)).toContain(others);
  });

  it("skips a conversation that runs, one the viewer may not delete, and an empty one", async () => {
    const { store, history, chat, running, may } = fixture();
    const scout = bot(store, "Scout");
    const runs = chat(scout, "Runs"), theirs = chat(scout, "Theirs"), mine = chat(scout, "Mine");
    running.add(runs);
    const request = { botIds: [scout.id], before: Date.now(), may: ((botId, threadId, trashed) => (threadId === theirs ? "no" : may(botId, threadId, trashed))) satisfies MayClear };
    expect(await history.preview(request)).toMatchObject({ threads: 1, running: 1 });
    expect(await history.clear(request)).toMatchObject({ cleared: 1, running: 1 });
    expect(threadsOf(store, scout.id)).toEqual(expect.arrayContaining([runs, theirs, scout.threadId]));
    expect(threadsOf(store, scout.id)).not.toContain(mine);
    expect(existsSync(work(scout.id, runs, "report.pdf"))).toBe(true);
    expect(store.messagesFor(theirs)).toHaveLength(1);
  });

  it("leaves a conversation that starts to run or is used while the clear measures", async () => {
    const started: string[] = [];
    let measuring = () => {};
    const { store, history, chat, may } = fixture({ uploadsByThread: () => { measuring(); return new Map(); } });
    const scout = bot(store, "Scout");
    const starts = chat(scout, "Starts"), used = chat(scout, "Used");
    const before = Date.now();
    measuring = () => { started.push(starts); store.appendMessage(used, { role: "user", kind: "text", text: "more", at: before + 5_000 }); };
    expect(await history.clear({ botIds: [scout.id], before, may: (botId, threadId, trashed) => (started.includes(threadId) ? "running" : may(botId, threadId, trashed)) })).toMatchObject({ cleared: 0, running: 1 });
    expect(threadsOf(store, scout.id)).toEqual(expect.arrayContaining([starts, used]));
  });

  it("takes only conversations with no activity after the age limit, in the Trash too", async () => {
    const { store, history, chat, ask } = fixture();
    const scout = bot(store, "Scout");
    const old = chat(scout, "Old"), oldTrashed = chat(scout, "Old trashed"), fresh = chat(scout, "Fresh");
    for (const id of [old, oldTrashed]) store.bot(scout.id)!.tasks!.find((task) => task.threadId === id)!.updatedAt = Date.now() - 40 * DAY;
    store.trashTasks(scout.id, [oldTrashed]);
    expect(await history.clear(ask([scout.id], Date.now() - 30 * DAY))).toMatchObject({ cleared: 2 });
    expect(threadsOf(store, scout.id)).toContain(fresh);
    expect(existsSync(work(scout.id, oldTrashed))).toBe(false);
  });

  it("keeps an upload and an engine session that something else still uses, and does not count them", async () => {
    const { store, history, chat, kept, ask } = fixture();
    const scout = bot(store, "Scout"), other = bot(store, "Other");
    chat(other, "Theirs", { uploads: [upload(1)], session: S1 });
    const alone = await history.preview(ask([scout.id]));
    chat(scout, "Old", { uploads: [upload(1), upload(2), upload(3)], session: S1 });
    kept.add(upload(2));
    const preview = await history.preview(ask([scout.id]));
    expect(alone.bytes).toBe(0);
    expect(preview.bytes).toBeLessThan(1360 + 400 + 400);
    expect((await history.clear(ask([scout.id])))!.freedBytes).toBe(preview.bytes);
    expect([stored(upload(1)), stored(upload(2)), stored(upload(3))]).toEqual([true, true, false]);
    expect(existsSync(join(claude, "projects", "-p", `${S1}.jsonl`))).toBe(true);
  });

  it("keeps the work folder that a conversation which stays works in", async () => {
    const { store, history, chat, ask, running } = fixture();
    const scout = bot(store, "Scout");
    const source = chat(scout, "Source");
    running.add(chat(scout, "Continues there", { cwd: work(scout.id, source) }));
    expect(await history.clear(ask([scout.id]))).toMatchObject({ cleared: 1, filesLeft: 0 });
    expect(existsSync(work(scout.id, source, "report.pdf"))).toBe(true);
  });

  it("keeps a work folder that an MCP server, a routine or a workflow names", async () => {
    let text = "";
    const { store, history, chat, ask } = fixture({ references: () => text });
    const scout = bot(store, "Scout");
    const named = chat(scout, "Has the script"), other = chat(scout, "Other");
    text = JSON.stringify([{ command: "node", args: [work(scout.id, named, "server.js")] }, { sourceThreadId: other }]);
    expect(await history.clear(ask([scout.id]))).toMatchObject({ cleared: 2, filesLeft: 0 });
    expect(existsSync(work(scout.id, named, "report.pdf"))).toBe(true);
    expect(existsSync(work(scout.id, other))).toBe(false);
  });

  it("stops for a backup or a move, and a later clear takes what was left", async () => {
    let paused = false;
    const { store, history, chat, ask } = fixture({ paused: () => paused });
    const scout = bot(store, "Scout");
    const thread = chat(scout, "Old");
    paused = true;
    expect(await history.clear(ask([scout.id]))).toMatchObject({ cleared: 0, pending: 1 });
    await history.resume();
    expect(existsSync(work(scout.id, thread, "report.pdf"))).toBe(true);
    paused = false;
    expect(await history.clear(ask([scout.id]))).toMatchObject({ cleared: 1, pending: 0 });
    expect(threadsOf(store, scout.id)).not.toContain(thread);
    expect(existsSync(work(scout.id, thread))).toBe(false);
  });

  it("never touches a folder of the person that a conversation worked in", async () => {
    const { store, history, chat, ask } = fixture();
    const scout = bot(store, "Scout");
    put(join(outside, "project", "main.ts"));
    put(checkpoint(scout.id, join(outside, "project")));
    chat(scout, "Project", { cwd: join(outside, "project") });
    await history.clear(ask([scout.id]));
    expect(existsSync(join(outside, "project", "main.ts"))).toBe(true);
    expect(existsSync(checkpoint(scout.id, join(outside, "project")))).toBe(false);
  });

  it("cannot leave the data folder through a link, and still clears the conversation", async () => {
    const { store, history, chat, ask, warnings } = fixture();
    const scout = bot(store, "Scout"), linked = bot(store, "Linked");
    put(join(outside, "keep.txt"));
    const inside = chat(scout, "Links out");
    symlinkSync(outside, work(scout.id, inside, "out"));
    const whole = chat(linked, "Whole folder is a link");
    put(join(outside, "bot", whole, "keep.txt"));
    rmSync(join(DATA_DIR, "task-workspaces", linked.id), { recursive: true });
    symlinkSync(join(outside, "bot"), join(DATA_DIR, "task-workspaces", linked.id));
    expect(await history.clear(ask([scout.id, linked.id]))).toMatchObject({ cleared: 2, filesLeft: 1 });
    expect(existsSync(work(scout.id, inside))).toBe(false);
    expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("xxxxxxxxxx");
    expect(existsSync(join(outside, "bot", whole, "keep.txt"))).toBe(true);
    expect(threadsOf(store, linked.id)).not.toContain(whole);
    expect(warnings.join()).toContain("not inside the data folder");
  });

  it("finishes after a restart what a stop cut short, and Restore refuses it meanwhile", async () => {
    const { store, chat } = fixture();
    const scout = bot(store, "Scout");
    const thread = chat(scout, "Old", { uploads: [upload(1)] });
    store.trashTasks(scout.id, [thread]);
    expect(store.beginHistoryClear(scout.id, [thread])).toEqual([thread]);
    expect(store.restoreTask(scout.id, thread)).toBeNull();
    expect(store.purgeTrashedThread({ kind: "bot", id: scout.id }, thread)).toBe(false);
    deleteThreads([thread]);

    const again = fixture();
    await again.history.resume();
    expect(threadsOf(again.store, scout.id)).not.toContain(thread);
    expect(existsSync(work(scout.id, thread))).toBe(false);
    expect(stored(upload(1))).toBe(false);
  });

  it("runs one clear at a time", async () => {
    const { store, history, chat, ask } = fixture();
    const scout = bot(store, "Scout");
    chat(scout, "Old");
    const first = history.clear(ask([scout.id]));
    expect(await history.clear(ask([scout.id]))).toBeNull();
    expect(await first).toMatchObject({ cleared: 1 });
  });
});

describe("automatic cleanup of old conversations", () => {
  const NOW = Date.now() + 1000 * DAY;
  const aged = (over: Partial<ClearHistoryDeps> = {}) => {
    const all = fixture({ now: () => NOW, ...over });
    const old = (owner: BotRecord, title: string, age: number) => {
      const threadId = all.chat(owner, title);
      all.store.bot(owner.id)!.tasks!.find((task) => task.threadId === threadId)!.updatedAt = NOW - age;
      return threadId;
    };
    return { ...all, old, task: (owner: BotRecord, threadId: string) => all.store.bot(owner.id)!.tasks!.find((task) => task.threadId === threadId)! };
  };

  it("is off by default", async () => {
    for (const cleanup of [undefined, () => null]) {
      const { store, history, old } = aged({ cleanup });
      const scout = bot(store, "Scout");
      const thread = old(scout, "Ancient", 900 * DAY);
      expect(await history.cleanUp()).toBeNull();
      expect(threadsOf(store, scout.id)).toContain(thread);
    }
  });

  it("takes what is exactly at the age or older, of every bot, and nothing younger", async () => {
    const may: MayClear = () => "yes";
    const { store, history, old } = aged({ cleanup: () => ({ days: 30, may }) });
    const scout = bot(store, "Scout"), other = bot(store, "Other");
    const older = old(scout, "Older", 31 * DAY), exact = old(other, "Exact", 30 * DAY), younger = old(scout, "Younger", 30 * DAY - 1);
    expect(await history.previewCleanup(30, may)).toMatchObject({ threads: 2, before: NOW - 30 * DAY });
    expect(await history.previewCleanup(90, may)).toMatchObject({ threads: 0 });
    expect(await history.cleanUp()).toMatchObject({ cleared: 2 });
    expect(threadsOf(store, scout.id)).not.toContain(older);
    expect(threadsOf(store, other.id)).not.toContain(exact);
    expect(threadsOf(store, scout.id)).toContain(younger);
    expect(existsSync(work(scout.id, older))).toBe(false);
    expect(existsSync(work(scout.id, younger, "report.pdf"))).toBe(true);
  });

  it("keeps what is pinned, unread, in the Trash or running", async () => {
    const running = new Set<string>();
    const { store, history, old, task } = aged({ cleanup: () => ({ days: 30, may: (_botId, threadId) => (running.has(threadId) ? "running" : "yes") }) });
    const scout = bot(store, "Scout");
    const [pinned, unread, trashed, runs, plain] = ["Pinned", "Unread", "Trashed", "Runs", "Plain"].map((title) => old(scout, title, 100 * DAY)) as [string, string, string, string, string];
    task(scout, pinned).pinned = true;
    task(scout, unread).unread = true;
    store.trashTasks(scout.id, [trashed]);
    running.add(runs);
    expect(await history.cleanUp()).toMatchObject({ cleared: 1, running: 1 });
    const stay = threadsOf(store, scout.id);
    for (const id of [pinned, unread, trashed, runs]) expect(stay).toContain(id);
    expect(stay).not.toContain(plain);
    expect(store.restoreTask(scout.id, trashed)).not.toBeNull();
  });

  it("counts the time from when a person took a conversation back, and keeps a snoozed one", async () => {
    let at = NOW;
    const { store, history, old, task } = aged({ now: () => at, cleanup: () => ({ days: 30, may: () => "yes" }) });
    const scout = bot(store, "Scout");
    const [restored, unpinned, read, asleep, awake, plain] = ["Restored", "Unpinned", "Read", "Asleep", "Awake", "Plain"].map((title) => old(scout, title, 1000 * DAY)) as [string, string, string, string, string, string];
    task(scout, unpinned).pinned = true;
    task(scout, read).unread = true;
    task(scout, asleep).snoozedUntil = 0;
    task(scout, awake).snoozedUntil = NOW - DAY;
    store.trashTasks(scout.id, [restored]);
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    try {
      store.restoreTask(scout.id, restored);
      store.patchTask(scout.id, unpinned, { pinned: false });
      store.patchTask(scout.id, read, { unread: false });
    } finally { vi.useRealTimers(); }
    expect(await history.cleanUp()).toMatchObject({ cleared: 1 });
    expect(threadsOf(store, scout.id)).not.toContain(plain);
    at = NOW + 30 * DAY;
    expect(await history.cleanUp()).toMatchObject({ cleared: 4 });
    expect(threadsOf(store, scout.id)).toContain(asleep);
  });

  it("starts the time again when the bots come back to this computer", async () => {
    const { store, history, old } = aged({ now: () => Date.now(), cleanup: () => ({ days: 30, may: () => "yes" }) });
    const scout = bot(store, "Scout"), atlas = bot(store, "Atlas");
    const first = old(scout, "First", 1100 * DAY), second = old(atlas, "Second", 1100 * DAY);
    const freeze = createMoveFreeze({ dataDir: DATA_DIR });
    history.start(freeze);
    expect(await history.previewCleanup(30, () => "yes")).toMatchObject({ threads: 2 });
    freeze.freeze(null);
    freeze.unfreeze();
    expect(await history.cleanUp()).toMatchObject({ cleared: 0 });

    store.keepThreads(atlas.id, 1);
    const moves = createBotMoves({ store, routines: () => null, webhooks: () => null, appEvents: () => null, waits: () => null, busy: () => false });
    await moves.hold(atlas.id, { id: MY_CLOUD_TEAM, name: "My Cloud" });
    moves.moved(atlas.id, { id: MY_CLOUD_TEAM, name: "My Cloud" });
    expect(moves.back(atlas.id)).toEqual({ released: true });
    expect(await history.cleanUp()).toMatchObject({ cleared: 0 });
    expect([...threadsOf(store, scout.id), ...threadsOf(store, atlas.id)]).toEqual(expect.arrayContaining([first, second]));
  });

  it("holds a backup off while it works, and takes nothing when a move starts while it measures", async () => {
    let paused = false, held = 0, most = 0;
    const { store, history, old } = aged({
      paused: () => paused, cleanup: () => ({ days: 30, may: () => "yes" }),
      lease: () => { most = Math.max(most, ++held); return () => { held--; }; },
    });
    const scout = bot(store, "Scout");
    const thread = old(scout, "Old", 100 * DAY);
    const going = history.cleanUp();
    expect(held).toBe(1);
    paused = true;
    expect(await going).toMatchObject({ cleared: 0, pending: 0 });
    expect(threadsOf(store, scout.id)).toContain(thread);
    expect([held, most]).toEqual([0, 1]);
  });

  it("takes nothing once it is switched off while it measures, or while a backup runs", async () => {
    let days: number | null = 30, paused = true;
    const { store, history, old } = aged({ paused: () => paused, cleanup: () => (days === null ? null : { days, may: () => "yes" }) });
    const scout = bot(store, "Scout");
    const thread = old(scout, "Old", 100 * DAY);
    expect(await history.cleanUp()).toBeNull();
    paused = false;
    const going = history.cleanUp();
    days = null;
    expect(await going).toMatchObject({ cleared: 0 });
    expect(threadsOf(store, scout.id)).toContain(thread);
  });
});
