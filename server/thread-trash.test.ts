import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { nextOpenThread } from "../shared/wire.ts";
import { DATA_DIR } from "./config.ts";
import type { ModelSelection } from "./contracts.ts";
import { createConversationShares } from "./host/conversation-shares.ts";
import { createDeleteLeftovers } from "./host/delete-leftovers.ts";
import { findActiveGroupTurn } from "./group-task-state.ts";
import { recallThreadIds } from "./recall.ts";
import { CLIENT_ALLOW, serviceAllowed, type RequestAuth } from "./request-auth.ts";
import { createChannelRoutes } from "./routes/channels.ts";
import { createTaskRoutes } from "./routes/tasks.ts";
import { createThreadTrashRoutes } from "./routes/thread-trash.ts";
import { Readable } from "node:stream";
import { readBody } from "./harness/http.ts";
import { refuseTrashedBodyThreads } from "./host/trashed-thread-gate.ts";
import { createVisibilityHost } from "./host/visibility-host.ts";
import { Store, toWireTask, type StoreChange } from "./store.ts";
import { PASS } from "./routes/table.ts";
import { createThreadTrash, revokeTrashedThreadGrants, THREAD_TRASH_MS, trashedRequestRefusal } from "./thread-trash.ts";

const selection = (): ModelSelection => ({ instanceId: "claude", model: "default" });
const DAY = 24 * 60 * 60 * 1000;
const OWNER: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
const BOT_SHELL: RequestAuth = { kind: "loopback", scopes: ["client"], trust: "service" };

function call(handler: (ctx: never) => Promise<unknown>, method: string, path: string, auth: RequestAuth = OWNER, body?: unknown) {
  const out: { status?: number; body?: any } = {};
  const url = new URL(`http://x${path}`);
  const result = handler({
    req: {}, res: {}, url, path: url.pathname, method, auth,
    json: (_res: unknown, status: number, payload: unknown) => { out.status = status; out.body = payload; },
    readBody: async () => body,
  } as never);
  return result.then((value) => ({ ...out, passed: value === PASS }));
}

describe("thread trash store", () => {
  beforeEach(() => rmSync(DATA_DIR, { recursive: true, force: true }));

  const seeded = () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const kept = bot.threadId;
    const doomed = store.createTask(bot.id, "Doomed")!;
    store.appendMessage(doomed.threadId, { role: "user", kind: "text", text: "remember the pineapple" });
    return { store, bot, kept, doomed };
  };

  it("AC-01 keeps messages, state and file records when a thread goes to the Trash", () => {
    const { store, bot, doomed } = seeded();
    const result = store.trashTasks(bot.id, [doomed.threadId], 1000);
    expect(result?.trashed).toEqual([doomed.threadId]);
    expect(store.trashedTaskByThread(bot.id, doomed.threadId)).toMatchObject({ threadId: doomed.threadId, trashedAt: 1000 });
    expect(new Store(selection).trashedTaskByThread(bot.id, doomed.threadId)?.trashedAt).toBe(1000);
    store.restoreTask(bot.id, doomed.threadId);
    expect(store.messagesFor(doomed.threadId).map((line) => line.text)).toEqual(["remember the pineapple"]);
  });

  it("AC-04 leaves a trashed thread out of lists, search scope, recall and frames", () => {
    const { store, bot, kept, doomed } = seeded();
    store.createTask(bot.id, "Other");
    store.trashTasks(bot.id, [doomed.threadId]);
    expect(store.tasks(bot.id).map((task) => task.threadId)).not.toContain(doomed.threadId);
    expect(store.taskByThread(bot.id, doomed.threadId)).toBeUndefined();
    expect(store.botByThread(doomed.threadId, true)).toBeNull();
    expect(store.botByThread(doomed.threadId)?.id).toBe(bot.id);
    expect(store.messagesFor(doomed.threadId)).toEqual([]);
    expect(store.activePath(doomed.threadId)).toEqual([]);
    expect(store.activeLeaf(doomed.threadId)).toBeNull();
    expect(recallThreadIds(store.bot(bot.id)!, new Map())).not.toContain(doomed.threadId);
    expect(recallThreadIds(store.bot(bot.id)!, new Map())).toContain(kept);
    expect(store.trashedThreadIds().has(doomed.threadId)).toBe(true);
    expect(nextOpenThread(store.bot(bot.id)!.tasks!)?.threadId).not.toBe(doomed.threadId);
  });

  it("AC-04 moves the open thread to the next open one and makes a fresh thread when none is left", () => {
    const { store, bot, kept, doomed } = seeded();
    store.switchTask(bot.id, doomed.threadId);
    store.trashTasks(bot.id, [doomed.threadId]);
    expect(store.bot(bot.id)!.threadId).toBe(kept);
    store.trashTasks(bot.id, [kept]);
    const live = store.tasks(bot.id);
    expect(live).toHaveLength(1);
    expect(live[0]!.threadId).not.toBe(kept);
    expect(store.bot(bot.id)!.threadId).toBe(live[0]!.threadId);
  });

  it("AC-04 refuses to append to a trashed thread", () => {
    const { store, bot, doomed } = seeded();
    store.trashTasks(bot.id, [doomed.threadId]);
    expect(() => store.appendMessage(doomed.threadId, { role: "user", kind: "text", text: "late" })).toThrow(/no such conversation/);
  });

  it("AC-04 does not put the purge mark on the wire", () => {
    const { store, bot, doomed } = seeded();
    store.trashTasks(bot.id, [doomed.threadId]);
    const task = store.trashedTaskByThread(bot.id, doomed.threadId)!;
    task.purgingAt = 5;
    expect(toWireTask(task, selection())).not.toHaveProperty("purgingAt");
  });

  it("AC-08 restores a thread with its messages, archive state and pin state", () => {
    const { store, bot, doomed } = seeded();
    store.patchTask(bot.id, doomed.threadId, { archivedAt: 77, pinned: true });
    const before = store.taskByThread(bot.id, doomed.threadId)!;
    const snapshot = { ...before };
    store.trashTasks(bot.id, [doomed.threadId]);
    expect(store.restoreTask(bot.id, doomed.threadId)).not.toBeNull();
    const after = store.taskByThread(bot.id, doomed.threadId)!;
    expect(after).toEqual({ ...snapshot, keptSince: expect.any(Number) });
    expect(after.archivedAt).toBe(77);
    expect(after.pinned).toBe(true);
    expect(store.messagesFor(doomed.threadId)).toHaveLength(1);
  });

  it("AC-08 restores a room thread", () => {
    const store = new Store(selection);
    const a = store.createBot({}, { seedMessages: false });
    const b = store.createBot({}, { seedMessages: false });
    const room = store.createGroup("Room", [a.id, b.id])!;
    const second = store.createGroupTask(room.id, "Second", false)!;
    expect(store.trashGroupTasks(room.id, [second.threadId])?.trashed).toEqual([second.threadId]);
    expect(store.groupTasks(room.id).map((task) => task.threadId)).not.toContain(second.threadId);
    expect(store.groupByThread(second.threadId, true)).toBeUndefined();
    expect(store.groupByThread(second.threadId)?.id).toBe(room.id);
    expect(store.restoreGroupTask(room.id, second.threadId)).not.toBeNull();
    expect(store.groupTaskByThread(room.id, second.threadId)?.trashedAt).toBeUndefined();
  });

  it("ignores a room speaker while its thread is in the Trash", () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const other = store.createBot({}, { seedMessages: false });
    const room = store.createGroup("Room", [bot.id, other.id])!;
    const task = store.createGroupTask(room.id, "Discussion", false)!;
    const speakers = new Map([[task.threadId, { botId: bot.id }]]);
    const current = () => findActiveGroupTurn(bot.id, store.groups, new Map(), speakers);
    expect(current()?.threadId).toBe(task.threadId);
    store.trashGroupTasks(room.id, [task.threadId]);
    expect(current()).toBeNull();
    store.restoreGroupTask(room.id, task.threadId);
    expect(current()?.threadId).toBe(task.threadId);
  });

  it("keeps at least one live thread in a room", () => {
    const store = new Store(selection);
    const a = store.createBot({}, { seedMessages: false });
    const b = store.createBot({}, { seedMessages: false });
    const room = store.createGroup("Room", [a.id, b.id])!;
    store.createGroupTask(room.id, "Second", false);
    expect(store.trashGroupTasks(room.id, store.groupTasks(room.id).map((task) => task.threadId))).toBeNull();
  });

  it("an empty-draft delete in a room keeps one live thread when the others are in the Trash", () => {
    const store = new Store(selection);
    const a = store.createBot({}, { seedMessages: false });
    const b = store.createBot({}, { seedMessages: false });
    const room = store.createGroup("Room", [a.id, b.id])!;
    const live = store.groupTasks(room.id).map((task) => task.threadId);
    const second = store.createGroupTask(room.id, "Second", false)!;
    expect(store.trashGroupTasks(room.id, [second.threadId])?.trashed).toEqual([second.threadId]);
    expect(store.deleteGroupTasks(room.id, live)).toBeNull();
    const after = store.group(room.id)!;
    expect(after.tasks!.filter((task) => task.trashedAt === undefined).map((task) => task.threadId)).toEqual(live);
    expect(after.tasks!.some((task) => task.threadId === second.threadId)).toBe(true);
  });

  it("an empty-draft delete in a room selects a live thread, never a trashed one", () => {
    const store = new Store(selection);
    const a = store.createBot({}, { seedMessages: false });
    const b = store.createBot({}, { seedMessages: false });
    const room = store.createGroup("Room", [a.id, b.id])!;
    const first = store.group(room.id)!.threadId;
    const trashed = store.createGroupTask(room.id, "Trashed", false)!;
    const other = store.createGroupTask(room.id, "Other", false)!;
    store.trashGroupTasks(room.id, [trashed.threadId]);
    expect(store.group(room.id)!.threadId).toBe(first);
    expect(store.deleteGroupTasks(room.id, [first])?.deleted).toEqual([first]);
    const after = store.group(room.id)!;
    expect(after.threadId).toBe(other.threadId);
    expect(after.tasks!.find((task) => task.threadId === after.threadId)?.trashedAt).toBeUndefined();
  });

  it("an empty-draft delete in a bot selects a live thread, never a trashed one", () => {
    const { store, bot, doomed } = seeded();
    store.createTask(bot.id, "Other");
    store.trashTasks(bot.id, [doomed.threadId]);
    const current = store.bot(bot.id)!.threadId;
    expect(store.deleteTasks(bot.id, [current])?.deleted).toEqual([current]);
    const after = store.bot(bot.id)!;
    const selected = after.tasks!.find((task) => task.threadId === after.threadId);
    expect(selected).toBeDefined();
    expect(selected!.trashedAt).toBeUndefined();
    expect(after.threadId).not.toBe(doomed.threadId);
    expect(after.threadId).not.toBe(current);
    expect(after.tasks!.some((task) => task.threadId === current)).toBe(false);
  });

  it("an empty-draft delete of the last live bot thread opens a fresh live thread, not a trashed one", () => {
    const { store, bot, kept, doomed } = seeded();
    store.trashTasks(bot.id, [doomed.threadId]);
    expect(store.deleteTasks(bot.id, [kept])?.deleted).toEqual([kept]);
    const after = store.bot(bot.id)!;
    const selected = after.tasks!.find((task) => task.threadId === after.threadId);
    expect(selected).toBeDefined();
    expect(selected!.trashedAt).toBeUndefined();
    expect(selected!.threadId).not.toBe(doomed.threadId);
    expect(store.trashedTaskByThread(bot.id, doomed.threadId)).toBeDefined();
  });

  it("removing a trashed thread leaves the selected thread live in a bot and in a room", () => {
    const { store, bot, doomed } = seeded();
    store.trashTasks(bot.id, [doomed.threadId], 10);
    const before = store.bot(bot.id)!.threadId;
    expect(store.purgeTrashedThread({ kind: "bot", id: bot.id }, doomed.threadId, 20)).toBe(true);
    expect(store.bot(bot.id)!.threadId).toBe(before);
    expect(store.taskByThread(bot.id, before)).toBeDefined();
    const a = store.createBot({}, { seedMessages: false });
    const b = store.createBot({}, { seedMessages: false });
    const room = store.createGroup("Room", [a.id, b.id])!;
    const second = store.createGroupTask(room.id, "Second", false)!;
    store.trashGroupTasks(room.id, [second.threadId], 10);
    const selected = store.group(room.id)!.threadId;
    expect(store.purgeTrashedThread({ kind: "group", id: room.id }, second.threadId, 20)).toBe(true);
    expect(store.group(room.id)!.threadId).toBe(selected);
    expect(store.groupTaskByThread(room.id, selected)).toBeDefined();
  });

  it("AC-09 removes a trashed thread for good and fires thread.deleted once", () => {
    const { store, bot, doomed } = seeded();
    const changes: StoreChange[] = [];
    store.onChange((change) => changes.push(change));
    store.trashTasks(bot.id, [doomed.threadId]);
    expect(store.purgeTrashedThread({ kind: "bot", id: bot.id }, doomed.threadId)).toBe(true);
    expect(store.messagesFor(doomed.threadId)).toEqual([]);
    expect(store.trashedTaskByThread(bot.id, doomed.threadId)).toBeUndefined();
    expect(store.bot(bot.id)!.tasks!.some((task) => task.threadId === doomed.threadId)).toBe(false);
    expect(changes.filter((change) => change.type === "thread.deleted")).toHaveLength(1);
  });

  it("refuses to purge a thread that is not in the Trash", () => {
    const { store, bot, doomed } = seeded();
    expect(store.purgeTrashedThread({ kind: "bot", id: bot.id }, doomed.threadId)).toBe(false);
    expect(store.taskByThread(bot.id, doomed.threadId)).toBeDefined();
  });

  it("AC-12 fires thread.trashed and never thread.deleted when a thread goes to the Trash", () => {
    const { store, bot, doomed } = seeded();
    const changes: StoreChange[] = [];
    store.onChange((change) => changes.push(change));
    store.trashTasks(bot.id, [doomed.threadId]);
    expect(changes.filter((change) => change.type === "thread.trashed")).toEqual([{ type: "thread.trashed", threadId: doomed.threadId }]);
    expect(changes.some((change) => change.type === "thread.deleted")).toBe(false);
  });

  it("revokes computer control and a conversation share when a thread goes to the Trash", () => {
    mkdirSync(DATA_DIR, { recursive: true });
    const shares = createConversationShares({ dataDir: DATA_DIR, team: true });
    shares.share("thread-a", "p_aaaaaaaaaaaaaaaaaaaaaa", "team");
    expect(shares.get("thread-a")).toBeDefined();
    const forgetComputerControl = vi.fn(() => ["bot-9"]);
    const announceControl = vi.fn();
    const forgetRun = vi.fn();
    revokeTrashedThreadGrants("thread-a", { forgetComputerControl, announceControl, forgetShares: (ids) => shares.forget(ids), forgetRun });
    expect(forgetComputerControl).toHaveBeenCalledWith("thread-a");
    expect(announceControl).toHaveBeenCalledWith("bot-9");
    expect(forgetRun).toHaveBeenCalledWith("thread-a");
    expect(shares.get("thread-a")).toBeUndefined();
  });
});

describe("thread trash sweep", () => {
  beforeEach(() => rmSync(DATA_DIR, { recursive: true, force: true }));

  const trashedAt = (store: Store, botId: string, threadId: string, at: number) => store.trashTasks(botId, [threadId], at);

  it("AC-10 keeps a thread at 29 days and removes it at 31 days", () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const task = store.createTask(bot.id, "Old")!;
    store.appendMessage(task.threadId, { role: "user", kind: "text", text: "old words" });
    const start = 1_000_000;
    trashedAt(store, bot.id, task.threadId, start);
    let clock = start + 29 * DAY;
    const sweeper = createThreadTrash({ store, now: () => clock });
    expect(sweeper.sweep()).toBe(0);
    expect(store.trashedTaskByThread(bot.id, task.threadId)).toBeDefined();
    clock = start + 31 * DAY;
    expect(sweeper.sweep()).toBe(1);
    expect(store.trashedTaskByThread(bot.id, task.threadId)).toBeUndefined();
    expect(store.messagesFor(task.threadId)).toEqual([]);
    expect(THREAD_TRASH_MS).toBe(30 * DAY);
  });

  it("AC-10 runs at start and every 6 hours", () => {
    vi.useFakeTimers();
    try {
      const trashedThreads = vi.fn(() => []);
      const sweeper = createThreadTrash({ store: { trashedThreads, purgeTrashedThread: () => false } });
      sweeper.start();
      expect(trashedThreads).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(6 * 60 * 60 * 1000);
      expect(trashedThreads).toHaveBeenCalledTimes(2);
      sweeper.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("AC-11 finishes a removal that stopped after the database step", () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const task = store.createTask(bot.id, "Half")!;
    store.appendMessage(task.threadId, { role: "user", kind: "text", text: "half gone" });
    const start = 1_000_000;
    trashedAt(store, bot.id, task.threadId, start);
    const failing = vi.spyOn(store as unknown as { deleteThreadRecord(): void }, "deleteThreadRecord").mockImplementationOnce(() => { throw new Error("stopped"); });
    const log = vi.fn();
    const sweeper = createThreadTrash({ store, now: () => start + 31 * DAY, log });
    expect(sweeper.sweep()).toBe(0);
    expect(log).toHaveBeenCalled();
    expect(store.messagesFor(task.threadId)).toEqual([]);
    const left = store.trashedTaskByThread(bot.id, task.threadId);
    expect(left?.purgingAt).toBeDefined();
    failing.mockRestore();
    const changes: StoreChange[] = [];
    store.onChange((change) => changes.push(change));
    expect(new Store(selection).trashedTaskByThread(bot.id, task.threadId)?.purgingAt).toBeDefined();
    expect(sweeper.sweep()).toBe(1);
    expect(store.trashedTaskByThread(bot.id, task.threadId)).toBeUndefined();
    expect(changes.filter((change) => change.type === "thread.deleted")).toHaveLength(1);
  });

  it("finishes a marked removal even before 30 days, and refuses to restore it", () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const task = store.createTask(bot.id, "Marked")!;
    trashedAt(store, bot.id, task.threadId, 5);
    store.trashedTaskByThread(bot.id, task.threadId)!.purgingAt = 6;
    expect(store.restoreTask(bot.id, task.threadId)).toBeNull();
    expect(createThreadTrash({ store, now: () => 10 }).sweep()).toBe(1);
  });
});

describe("thread trash request gate", () => {
  const trashed = new Set(["t-trashed"]);
  const gate = (path: string, referencing: string[] = [], underRemoval: string[] = []) =>
    trashedRequestRefusal({ path: path.split("?")[0]!, query: new URL(`http://x${path}`).searchParams, trashed: () => trashed, referencing: () => referencing, underRemoval: () => underRemoval });

  it("answers 404 for reads and writes by thread id", () => {
    expect(gate("/api/threads/t-trashed/messages")).toBe("no such conversation");
    expect(gate("/api/threads/t-trashed/export?format=json")).toBe("no such conversation");
    expect(gate("/api/bots/b1/tasks/t-trashed")).toBe("no such conversation");
    expect(gate("/api/groups/g1/tasks/t-trashed/forks")).toBe("no such conversation");
    expect(gate("/api/search?threadId=t-trashed")).toBe("no such conversation");
  });

  it("answers 404 for a file only a trashed thread holds, and serves a file a live thread also holds", () => {
    expect(gate("/api/attachments/a.png", ["t-trashed"])).toBe("no such attachment");
    expect(gate("/api/attachments/a.png", ["t-trashed", "t-live"])).toBeNull();
    expect(gate("/api/attachments/a.png", [])).toBeNull();
    expect(gate("/api/attachments/a.png", [], ["t-trashed"])).toBe("no such attachment");
    expect(gate("/api/attachments/a.png", ["t-live"], ["t-trashed"])).toBeNull();
  });

  it("lets the Trash routes and live threads through", () => {
    expect(gate("/api/trash")).toBeNull();
    expect(gate("/api/bots/b1/tasks/t-trashed/restore")).toBeNull();
    expect(gate("/api/groups/g1/tasks/t-trashed/permanent")).toBeNull();
    expect(gate("/api/threads/t-live/messages")).toBeNull();
  });

  it("lets a lease release reach the computer control after its thread went to the Trash, but not a read", () => {
    const control = "/api/bots/b1/computer/control?threadId=t-trashed";
    expect(gate(control)).toBe("no such conversation");
    expect(trashedRequestRefusal({ path: "/api/bots/b1/computer/control", method: "POST", query: new URL(`http://x${control}`).searchParams, trashed: () => trashed, referencing: () => [], underRemoval: () => [] })).toBeNull();
  });
});

describe("thread trash routes", () => {
  beforeEach(() => rmSync(DATA_DIR, { recursive: true, force: true }));

  const setup = (over: { refusal?: (auth: RequestAuth, threadId: string) => string | null; visible?: boolean } = {}) => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const doomed = store.createTask(bot.id, "Doomed")!;
    store.trashTasks(bot.id, [doomed.threadId], 1000);
    const visibleSet = { bot: () => over.visible ?? true, group: () => over.visible ?? true, thread: () => over.visible ?? true } as never;
    const handler = createThreadTrashRoutes({
      store, visibleFor: () => visibleSet, cloudThreadRefusal: over.refusal ?? (() => null),
      publicBot: (record) => ({ id: record.id }) as never, wireTask: (task) => ({ threadId: task.threadId, trashedAt: task.trashedAt }) as never,
      groupState: (group) => ({ id: group.id }) as never,
    }) as (ctx: never) => Promise<unknown>;
    return { store, bot, doomed, handler };
  };

  it("lists the Trash newest first with the removal time", async () => {
    const { store, bot, doomed, handler } = setup();
    const second = store.createTask(bot.id, "Second")!;
    store.trashTasks(bot.id, [second.threadId], 2000);
    const res = await call(handler, "GET", "/api/trash");
    expect(res.status).toBe(200);
    expect(res.body.threads.map((row: any) => row.task.threadId)).toEqual([second.threadId, doomed.threadId]);
    expect(res.body.threads[1]).toMatchObject({ kind: "bot", ownerId: bot.id, purgeAt: 1000 + THREAD_TRASH_MS });
  });

  it("keeps the removal fields of an interrupted removal off the Trash list, for a bot thread and a room thread", async () => {
    const { store, bot, doomed } = setup();
    const other = store.createBot({}, { seedMessages: false });
    const group = store.createGroup("Room", [bot.id, other.id])!;
    const roomTask = store.createGroupTask(group.id, "Half", false)!;
    store.trashGroupTasks(group.id, [roomTask.threadId], 3000);
    for (const task of [store.trashedTaskByThread(bot.id, doomed.threadId)!, store.group(group.id)!.tasks!.find((t) => t.threadId === roomTask.threadId)!]) {
      task.purgingAt = 5;
      task.purgeUploads = ["a.png"];
    }
    const full = createThreadTrashRoutes({
      store, visibleFor: () => ({ bot: () => true, group: () => true, thread: () => true }) as never, cloudThreadRefusal: () => null,
      publicBot: (record) => ({ id: record.id }) as never, wireTask: (task) => toWireTask(task, selection()),
      groupState: (record) => ({ id: record.id }) as never,
    }) as (ctx: never) => Promise<unknown>;
    const res = await call(full, "GET", "/api/trash");
    const rows = res.body.threads as Array<{ kind: string; task: Record<string, unknown> }>;
    expect(rows.map((row) => row.kind).sort()).toEqual(["bot", "room"]);
    for (const row of rows) {
      expect(row.task).not.toHaveProperty("purgingAt");
      expect(row.task).not.toHaveProperty("purgeUploads");
    }
    expect(JSON.stringify(res.body)).not.toContain("a.png");
  });

  it("restores and then permanently removes", async () => {
    const { store, bot, doomed, handler } = setup();
    const restored = await call(handler, "POST", `/api/bots/${bot.id}/tasks/${doomed.threadId}/restore`);
    expect(restored.status).toBe(200);
    expect(store.taskByThread(bot.id, doomed.threadId)).toBeDefined();
    expect((await call(handler, "DELETE", `/api/bots/${bot.id}/tasks/${doomed.threadId}/permanent`)).status).toBe(404);
    store.trashTasks(bot.id, [doomed.threadId]);
    expect((await call(handler, "DELETE", `/api/bots/${bot.id}/tasks/${doomed.threadId}/permanent`)).status).toBe(200);
    expect(store.bot(bot.id)!.tasks!.some((task) => task.threadId === doomed.threadId)).toBe(false);
  });

  it("answers 409 and keeps the thread in the Trash while an upload stays", async () => {
    const { store, bot, doomed, handler } = setup();
    const upload = "00000001-0000-4000-8000-000000000000.png";
    store.restoreTask(bot.id, doomed.threadId);
    store.appendMessage(doomed.threadId, { role: "user", kind: "text", text: `![photo](/api/attachments/${upload})` });
    const file = join(DATA_DIR, "attachments", upload);
    mkdirSync(join(DATA_DIR, "attachments"), { recursive: true });
    writeFileSync(file, "x");
    store.trashTasks(bot.id, [doomed.threadId], 1000);
    createDeleteLeftovers({
      dataDir: DATA_DIR, store, threadsReferencing: () => [], keptAttachments: () => new Set(), deleteAttachment: () => false,
      engineFolders: () => ({ claude: [], codex: [], pi: [] }), layers: { journalFile: () => "", forget: () => {} }, defer: () => {},
    });
    const res = await call(handler, "DELETE", `/api/bots/${bot.id}/tasks/${doomed.threadId}/permanent`);
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: "removal not finished" });
    expect(existsSync(file)).toBe(true);
    const listed = await call(handler, "GET", "/api/trash");
    expect(listed.body.threads.map((row: any) => row.task.threadId)).toContain(doomed.threadId);
  });

  it("AC-13 refuses a bot shell on every Trash route and keeps bots out of the allow lists", async () => {
    const { bot, doomed, handler } = setup();
    for (const [method, path] of [["GET", "/api/trash"], ["POST", `/api/bots/${bot.id}/tasks/${doomed.threadId}/restore`], ["DELETE", `/api/bots/${bot.id}/tasks/${doomed.threadId}/permanent`]] as const) {
      expect((await call(handler, method, path, BOT_SHELL)).status).toBe(403);
      expect(serviceAllowed(method, path)).toBe(false);
    }
    expect(CLIENT_ALLOW.some((rule) => rule.path.test(`/api/bots/${bot.id}/tasks/x/permanent`) && rule.methods.includes("DELETE"))).toBe(true);
  });

  it("AC-14 answers 403 to a client session for a thread it does not own, and hides it from its list", async () => {
    const client: RequestAuth = { kind: "session", session: {} as never, via: "bearer", scopes: ["client"] };
    const { bot, doomed, handler } = setup({ refusal: (auth) => (auth.kind === "session" ? "On this Cloud you can only change conversations you started." : null) });
    expect((await call(handler, "POST", `/api/bots/${bot.id}/tasks/${doomed.threadId}/restore`, client)).status).toBe(403);
    expect((await call(handler, "DELETE", `/api/bots/${bot.id}/tasks/${doomed.threadId}/permanent`, client)).status).toBe(403);
    expect((await call(handler, "GET", "/api/trash", client)).body.threads).toEqual([]);
  });

  it("answers 404 for a thread the viewer cannot see, and for a thread not in the Trash", async () => {
    const hidden = setup({ visible: false });
    expect((await call(hidden.handler, "POST", `/api/bots/${hidden.bot.id}/tasks/${hidden.doomed.threadId}/restore`)).status).toBe(404);
    const open = setup();
    expect((await call(open.handler, "POST", `/api/bots/${open.bot.id}/tasks/${open.bot.threadId}/restore`)).status).toBe(404);
  });
});

describe("thread trash through the delete routes", () => {
  beforeEach(() => rmSync(DATA_DIR, { recursive: true, force: true }));

  const taskHarness = (busy: (threadId: string) => boolean = () => false, over: Record<string, unknown> = {}) => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const cancelDirect = vi.fn();
    const forget = vi.fn();
    const deps = {
      store, coordinator: { cancelDirect }, handoffs: { forget }, skillReview: { dropThread: vi.fn() },
      phoneSecretSubmissions: { hasThread: (id: string) => over.credential === id, hasBot: () => false }, routines: () => ({ isActiveThread: (id: string) => over.routine === id }),
      threadBusy: (_bot: string, id: string) => busy(id), cloudThreadRefusal: () => null, publicBot: (record: { id: string }) => ({ id: record.id }),
      settleDirectFollowup: vi.fn(), clearTurnDigestState: vi.fn(), revokeInternalCapabilitiesForThread: vi.fn(),
      stagedSkillCleanupsForThread: () => [], rejectDeletedThreadSkillStages: vi.fn(), directTurnGenerationByThread: new Map(),
    };
    const handler = createTaskRoutes(deps as never) as unknown as (ctx: never) => Promise<unknown>;
    return { store, bot, handler, cancelDirect, forget, deps };
  };

  it("AC-01 a single delete moves the thread to the Trash and cancels its hand-offs", async () => {
    const { store, bot, handler, cancelDirect, forget } = taskHarness();
    const task = store.createTask(bot.id, "One")!;
    const res = await call(handler, "DELETE", `/api/bots/${bot.id}/tasks/${task.threadId}`);
    expect(res.status).toBe(200);
    expect(store.trashedTaskByThread(bot.id, task.threadId)).toBeDefined();
    expect(cancelDirect).toHaveBeenCalledWith(task.threadId, expect.any(String));
    expect(forget).toHaveBeenCalledWith(task.threadId);
  });

  it("an empty draft delete with ifEmpty stays permanent", async () => {
    const { store, bot, handler } = taskHarness();
    const task = store.createTask(bot.id)!;
    const res = await call(handler, "DELETE", `/api/bots/${bot.id}/tasks/${task.threadId}?ifEmpty=1`);
    expect(res.status).toBe(200);
    expect(store.trashedTaskByThread(bot.id, task.threadId)).toBeUndefined();
    expect(store.bot(bot.id)!.tasks!.some((candidate) => candidate.threadId === task.threadId)).toBe(false);
  });

  it("AC-02 a bulk delete trashes the allowed threads and reports a busy one", async () => {
    let busyId = "";
    const { store, bot, handler } = taskHarness((id) => id === busyId);
    const a = store.createTask(bot.id, "A")!;
    const busy = store.createTask(bot.id, "Busy")!;
    busyId = busy.threadId;
    const res = await call(handler, "POST", `/api/bots/${bot.id}/tasks/delete`, OWNER, { threadIds: [a.threadId, busy.threadId, "missing"] });
    expect(res.status).toBe(200);
    expect(res.body.deleted).toEqual([a.threadId]);
    expect(res.body.refused).toEqual(expect.arrayContaining([{ threadId: busy.threadId, reason: "busy" }, { threadId: "missing", reason: "not-found" }]));
    expect(store.trashedTaskByThread(bot.id, a.threadId)).toBeDefined();
    expect(store.taskByThread(bot.id, busy.threadId)).toBeDefined();
  });

  it("AC-03 refuses a busy thread, a credential save and an active routine thread with 409", async () => {
    let busyId = "";
    const { store, bot, handler } = taskHarness((id) => id === busyId, {});
    const busy = store.createTask(bot.id, "Busy")!;
    busyId = busy.threadId;
    expect((await call(handler, "DELETE", `/api/bots/${bot.id}/tasks/${busy.threadId}`)).status).toBe(409);
    const credential = taskHarness(() => false, {});
    const secret = credential.store.createTask(credential.bot.id, "Secret")!;
    const withCredential = createTaskRoutes({ ...credential.deps, phoneSecretSubmissions: { hasThread: (id: string) => id === secret.threadId, hasBot: () => false } } as never) as unknown as (ctx: never) => Promise<unknown>;
    expect((await call(withCredential, "DELETE", `/api/bots/${credential.bot.id}/tasks/${secret.threadId}`)).status).toBe(409);
    const active = taskHarness();
    const routineThread = active.store.createTask(active.bot.id, "Routine")!;
    const withRoutine = createTaskRoutes({ ...active.deps, routines: () => ({ isActiveThread: (id: string) => id === routineThread.threadId }) } as never) as unknown as (ctx: never) => Promise<unknown>;
    expect((await call(withRoutine, "DELETE", `/api/bots/${active.bot.id}/tasks/${routineThread.threadId}`)).status).toBe(409);
    expect(store.taskByThread(bot.id, busy.threadId)?.trashedAt).toBeUndefined();
  });

  it("AC-05 a room thread cancels its hand-offs when it goes to the Trash, in a bulk delete too", async () => {
    const store = new Store(selection);
    const a = store.createBot({}, { seedMessages: false });
    const b = store.createBot({}, { seedMessages: false });
    const room = store.createGroup("Room", [a.id, b.id])!;
    const second = store.createGroupTask(room.id, "Second", false)!;
    const third = store.createGroupTask(room.id, "Third", false)!;
    const cancelRoom = vi.fn();
    const cancelDirect = vi.fn();
    const handler = createChannelRoutes({
      store, coordinator: { cancelRoom, cancelDirect }, phoneSecretSubmissions: { hasThread: () => false, hasGroup: () => false },
      groupThreadIsWorking: () => false, cloudThreadRefusal: () => null, lastReply: new Map(), clearTurnDigestState: vi.fn(),
      skillReview: { dropThread: vi.fn() }, revokeInternalCapabilitiesForThread: vi.fn(), stagedSkillCleanupsForThread: () => [],
      rejectDeletedThreadSkillStages: vi.fn(), groupWithThread: (group: { id: string }) => ({ id: group.id }), desktopManaged: true,
      routines: () => null,
    } as never) as unknown as (ctx: never) => Promise<unknown>;
    expect((await call(handler, "DELETE", `/api/groups/${room.id}/tasks/${second.threadId}`)).status).toBe(200);
    expect(store.groupTaskByThread(room.id, second.threadId)).toBeUndefined();
    expect(cancelRoom).toHaveBeenCalledWith(room.id, second.threadId, expect.any(String));
    const bulk = await call(handler, "POST", `/api/groups/${room.id}/tasks/delete`, OWNER, { threadIds: [third.threadId] });
    expect(bulk.status).toBe(200);
    expect(bulk.body.deleted).toEqual([third.threadId]);
    expect(cancelRoom).toHaveBeenCalledWith(room.id, third.threadId, expect.any(String));
    expect(store.groupTasks(room.id).length).toBeGreaterThan(0);
  });
});

describe("thread trash keeps its owner for permission checks", () => {
  beforeEach(() => rmSync(DATA_DIR, { recursive: true, force: true }));

  it("a person who cannot see a thread cannot see it after it goes to the Trash", async () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const task = store.createTask(bot.id, "Hidden")!;
    const host = createVisibilityHost({ store: () => store, routines: () => null, team: false, audiencesFor: () => undefined, threadsReferencing: () => [], grantFor: () => ({ departments: new Map(), bots: new Map() }) });
    const member: RequestAuth = { kind: "session", session: { email: "m@example.com" } as never, via: "bearer", scopes: ["client"] };
    const seen = () => host.visibleTo(host.viewerFor(member));
    expect(seen().thread(task.threadId)).toBe(false);
    expect(host.subjectVisible({ kind: "thread", id: task.threadId }, seen())).toBe(false);
    store.trashTasks(bot.id, [task.threadId], 1000);
    host.forgetVisibility();
    expect(seen().thread(task.threadId)).toBe(false);
    expect(host.subjectVisible({ kind: "thread", id: task.threadId }, seen())).toBe(false);
    const handler = createThreadTrashRoutes({
      store, visibleFor: () => seen(), cloudThreadRefusal: () => null,
      publicBot: () => ({}) as never, wireTask: () => ({}) as never, groupState: () => ({}) as never,
    }) as (ctx: never) => Promise<unknown>;
    expect((await call(handler, "GET", "/api/trash", member)).body.threads).toEqual([]);
    expect((await call(handler, "POST", `/api/bots/${bot.id}/tasks/${task.threadId}/restore`, member)).status).toBe(404);
    expect((await call(handler, "DELETE", `/api/bots/${bot.id}/tasks/${task.threadId}/permanent`, member)).status).toBe(404);
    expect(store.trashedTaskByThread(bot.id, task.threadId)).toBeDefined();
  });

  const bodyOf = (body: unknown, path: string, selected?: string) => {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { headers: {} });
    refuseTrashedBodyThreads(req as never, path, new Set(["t-trashed"]), () => selected);
    return readBody(req as never).then(() => "ok", (error: { status?: number }) => error.status);
  };

  it("refuses a trashed thread id in a JSON body", async () => {
    expect(await bodyOf({ threadId: "t-trashed", text: "hi" }, "/api/bots/b1/messages")).toBe(404);
    expect(await bodyOf({ threadIds: ["t-live", "t-trashed"] }, "/api/bots/b1/tasks/delete")).toBe(404);
    expect(await bodyOf({ meta: { continueFrom: "t-trashed" } }, "/api/bots/b1/tasks")).toBe(404);
    expect(await bodyOf({ threadId: "t-live" }, "/api/bots/b1/messages")).toBe("ok");
  });

  it("refuses a selected-thread route that falls back to a trashed selected thread", async () => {
    expect(await bodyOf({ text: "hi" }, "/api/bots/b1/messages", "t-trashed")).toBe(404);
    expect(await bodyOf({ text: "hi", threadId: "t-live" }, "/api/bots/b1/messages", "t-trashed")).toBe("ok");
    expect(await bodyOf({ text: "hi" }, "/api/bots/b1/messages", "t-live")).toBe("ok");
  });
});
