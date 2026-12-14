import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR, EVENTS_DIR } from "./config.ts";
import type { ModelSelection } from "./contracts.ts";
import { createDeleteLeftovers, engineSessionFolders } from "./host/delete-leftovers.ts";
import { threadsReferencing } from "./message-db.ts";
import { createBook } from "./skill-workshop/book.ts";
import { Store } from "./store.ts";
import { createThreadTrash, trashedRequestRefusal } from "./thread-trash.ts";

const selection = (): ModelSelection => ({ instanceId: "claude", model: "default" });
const DAY = 24 * 60 * 60 * 1000;
const UPLOAD = "00000001-0000-4000-8000-000000000000.png";
const SESSION = "11111111-1111-4111-8111-111111111111";

function wireLeftovers(store: Store, over: Partial<Parameters<typeof createDeleteLeftovers>[0]> = {}): void {
  createDeleteLeftovers({
    dataDir: DATA_DIR,
    store,
    threadsReferencing: () => [],
    keptAttachments: () => new Set(),
    deleteAttachment: (name) => rmSync(join(DATA_DIR, "attachments", name)),
    engineFolders: () => ({ claude: [], codex: [], pi: [] }),
    layers: { journalFile: (layer) => join(DATA_DIR, "memory-journal", `${layer}.ndjson`), forget: () => {} },
    defer: (flush) => flush(),
    ...over,
  });
}

describe("a removal that a restart stops", () => {
  beforeEach(() => rmSync(DATA_DIR, { recursive: true, force: true }));

  it("retries skill cleanup after a failed write and a restart", () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const task = store.createTask(bot.id, "Private")!;
    const { threadId } = task;
    const books = createBook(join(DATA_DIR, "skill-workshop", "proposals"));
    const revision = { name: "private-notes", sha256: "a".repeat(64) };
    const book = books.read(bot.id);
    book.origins.push({ ...revision, threadId, requestId: "receipt", audience: "private" });
    book.calls.push({ ...revision, threadId, id: "call", rated: false });
    books.save(bot.id, book);
    const fail = vi.fn(() => { throw new Error("read-only disk"); });
    wireLeftovers(store, { dropThreadSkills: fail, warn: vi.fn() });
    store.trashTasks(bot.id, [threadId]);
    expect(fail).not.toHaveBeenCalled();
    expect(store.purgeTrashedThread({ kind: "bot", id: bot.id }, threadId)).toBe(false);
    expect(fail).toHaveBeenCalledExactlyOnceWith(threadId);
    expect(store.trashedTaskByThread(bot.id, threadId)?.purgingAt).toBeDefined();
    expect(books.read(bot.id)).toEqual(book);

    const fresh = new Store(selection);
    const clean = vi.fn((id: string) => books.dropThread(bot.id, id));
    wireLeftovers(fresh, { dropThreadSkills: clean });
    expect(createThreadTrash({ store: fresh }).sweep()).toBe(1);
    expect(clean).toHaveBeenCalledExactlyOnceWith(threadId);
    expect(books.read(bot.id)).toEqual({ ...book, calls: [], origins: [revision] });
    expect(fresh.trashedTaskByThread(bot.id, threadId)).toBeUndefined();
  });

  it("still removes the uploads of a bot thread when a new process finishes it", () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const task = store.createTask(bot.id, "Half")!;
    store.appendMessage(task.threadId, { role: "user", kind: "text", text: `![photo](/api/attachments/${UPLOAD})` });
    const file = join(DATA_DIR, "attachments", UPLOAD);
    mkdirSync(join(DATA_DIR, "attachments"), { recursive: true });
    writeFileSync(file, "x");
    const start = 1_000_000;
    store.trashTasks(bot.id, [task.threadId], start);
    vi.spyOn(store as unknown as { deleteThreadRecord(): void }, "deleteThreadRecord").mockImplementationOnce(() => { throw new Error("stopped"); });
    expect(createThreadTrash({ store, now: () => start + 31 * DAY, log: vi.fn() }).sweep()).toBe(0);
    expect(store.messagesFor(task.threadId)).toEqual([]);
    expect(existsSync(file)).toBe(true);

    const fresh = new Store(selection);
    expect(fresh.trashedTaskByThread(bot.id, task.threadId)?.purgeUploads).toEqual([UPLOAD]);
    wireLeftovers(fresh);
    expect(createThreadTrash({ store: fresh, now: () => start + 32 * DAY }).sweep()).toBe(1);
    expect(existsSync(file)).toBe(false);
    expect(fresh.trashedTaskByThread(bot.id, task.threadId)).toBeUndefined();
  });

  it("does the same for a channel thread", () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const other = store.createBot({}, { seedMessages: false });
    const group = store.createGroup("Room", [bot.id, other.id])!;
    const task = store.createGroupTask(group.id, "Half", false)!;
    store.appendMessage(task.threadId, { role: "user", kind: "text", text: `![photo](/api/attachments/${UPLOAD})` });
    const file = join(DATA_DIR, "attachments", UPLOAD);
    mkdirSync(join(DATA_DIR, "attachments"), { recursive: true });
    writeFileSync(file, "x");
    const start = 1_000_000;
    store.trashGroupTasks(group.id, [task.threadId], start);
    vi.spyOn(store as unknown as { deleteThreadRecord(): void }, "deleteThreadRecord").mockImplementationOnce(() => { throw new Error("stopped"); });
    expect(createThreadTrash({ store, now: () => start + 31 * DAY, log: vi.fn() }).sweep()).toBe(0);
    expect(existsSync(file)).toBe(true);

    const fresh = new Store(selection);
    wireLeftovers(fresh);
    expect(createThreadTrash({ store: fresh, now: () => start + 32 * DAY }).sweep()).toBe(1);
    expect(existsSync(file)).toBe(false);
  });

  it("removes the uploads before purge returns, even when the deferred clean-up never runs", () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const task = store.createTask(bot.id, "Held")!;
    store.appendMessage(task.threadId, { role: "user", kind: "text", text: `![photo](/api/attachments/${UPLOAD})` });
    const file = join(DATA_DIR, "attachments", UPLOAD);
    mkdirSync(join(DATA_DIR, "attachments"), { recursive: true });
    writeFileSync(file, "x");
    wireLeftovers(store, { defer: () => {} });
    store.trashTasks(bot.id, [task.threadId], 1_000_000);
    expect(store.purgeTrashedThread({ kind: "bot", id: bot.id }, task.threadId, 1_000_000 + 31 * DAY)).toBe(true);
    expect(existsSync(file)).toBe(false);

    const fresh = new Store(selection);
    wireLeftovers(fresh, { defer: () => {} });
    expect(fresh.trashedTaskByThread(bot.id, task.threadId)).toBeUndefined();
    expect(createThreadTrash({ store: fresh, now: () => 1_000_000 + 32 * DAY }).sweep()).toBe(0);
  });

  it("keeps the record of a bot thread while an upload stays, and the next sweep finishes it", () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const task = store.createTask(bot.id, "Stuck")!;
    store.appendMessage(task.threadId, { role: "user", kind: "text", text: `![photo](/api/attachments/${UPLOAD})` });
    const file = join(DATA_DIR, "attachments", UPLOAD);
    mkdirSync(join(DATA_DIR, "attachments"), { recursive: true });
    writeFileSync(file, "x");
    let failures = 1;
    wireLeftovers(store, { defer: () => {}, deleteAttachment: (name) => { if (failures-- > 0) throw new Error("busy"); rmSync(join(DATA_DIR, "attachments", name)); } });
    const start = 1_000_000;
    store.trashTasks(bot.id, [task.threadId], start);
    const sweeper = createThreadTrash({ store, now: () => start + 31 * DAY, log: vi.fn() });
    expect(sweeper.sweep()).toBe(0);
    expect(existsSync(file)).toBe(true);
    const left = store.trashedTaskByThread(bot.id, task.threadId);
    expect(left?.purgingAt).toBeDefined();
    expect(left?.purgeUploads).toEqual([UPLOAD]);
    expect(new Store(selection).trashedTaskByThread(bot.id, task.threadId)?.purgeUploads).toEqual([UPLOAD]);
    expect(sweeper.sweep()).toBe(1);
    expect(existsSync(file)).toBe(false);
    expect(store.trashedTaskByThread(bot.id, task.threadId)).toBeUndefined();
  });

  it("keeps the record when an upload delete reports failure without a throw, and a new process finishes it", () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const task = store.createTask(bot.id, "Stuck")!;
    store.appendMessage(task.threadId, { role: "user", kind: "text", text: `![photo](/api/attachments/${UPLOAD})` });
    const file = join(DATA_DIR, "attachments", UPLOAD);
    mkdirSync(join(DATA_DIR, "attachments"), { recursive: true });
    writeFileSync(file, "x");
    wireLeftovers(store, { defer: () => {}, deleteAttachment: () => false });
    const start = 1_000_000;
    store.trashTasks(bot.id, [task.threadId], start);
    expect(store.purgeTrashedThread({ kind: "bot", id: bot.id }, task.threadId, start + 31 * DAY)).toBe(false);
    expect(existsSync(file)).toBe(true);
    expect(store.trashedTaskByThread(bot.id, task.threadId)?.purgingAt).toBeDefined();

    const fresh = new Store(selection);
    expect(fresh.trashedTaskByThread(bot.id, task.threadId)?.purgeUploads).toEqual([UPLOAD]);
    wireLeftovers(fresh, { defer: () => {} });
    expect(createThreadTrash({ store: fresh, now: () => start + 32 * DAY }).sweep()).toBe(1);
    expect(existsSync(file)).toBe(false);
    expect(fresh.trashedTaskByThread(bot.id, task.threadId)).toBeUndefined();
  });

  it("does the same for a channel thread", () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const other = store.createBot({}, { seedMessages: false });
    const group = store.createGroup("Room", [bot.id, other.id])!;
    const task = store.createGroupTask(group.id, "Stuck", false)!;
    store.appendMessage(task.threadId, { role: "user", kind: "text", text: `![photo](/api/attachments/${UPLOAD})` });
    const file = join(DATA_DIR, "attachments", UPLOAD);
    mkdirSync(join(DATA_DIR, "attachments"), { recursive: true });
    writeFileSync(file, "x");
    let failures = 1;
    wireLeftovers(store, { defer: () => {}, deleteAttachment: (name) => { if (failures-- > 0) throw new Error("busy"); rmSync(join(DATA_DIR, "attachments", name)); } });
    const start = 1_000_000;
    store.trashGroupTasks(group.id, [task.threadId], start);
    const sweeper = createThreadTrash({ store, now: () => start + 31 * DAY, log: vi.fn() });
    expect(sweeper.sweep()).toBe(0);
    expect(existsSync(file)).toBe(true);
    expect(store.trashedThreads().some((row) => row.task.threadId === task.threadId)).toBe(true);
    expect(sweeper.sweep()).toBe(1);
    expect(existsSync(file)).toBe(false);
    expect(store.trashedThreads().some((row) => row.task.threadId === task.threadId)).toBe(false);
  });

  it.each(["bot", "group"] as const)("keeps the %s until a restarted sweep can finish its purge", (kind) => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const other = store.createBot({}, { seedMessages: false });
    const owner = { kind, id: kind === "bot" ? bot.id : store.createGroup("Room", [bot.id, other.id])!.id };
    const removeOwner = (db: Store) => kind === "bot" ? db.deleteBot(owner.id) : db.deleteGroup(owner.id);
    const task = kind === "bot" ? store.createTask(owner.id, "Pending")! : store.createGroupTask(owner.id, "Pending", false)!;
    const shared = "00000002-0000-4000-8000-000000000000.png";
    const link = (name: string) => `![photo](/api/attachments/${name})`;
    store.appendMessage(other.threadId, { role: "user", kind: "text", text: link(shared) });
    store.appendMessage(task.threadId, { role: "user", kind: "text", text: `${link(UPLOAD)} ${link(shared)}` });
    const uploads = join(DATA_DIR, "attachments");
    const engine = join(DATA_DIR, "engine");
    const project = join(engine, "projects", "-work");
    const box = join(DATA_DIR, "box-uploads", bot.id, task.threadId);
    for (const dir of [uploads, project, box, EVENTS_DIR]) mkdirSync(dir, { recursive: true });
    const files = [join(uploads, UPLOAD), join(project, `${SESSION}.jsonl`), join(box, "notes.txt")];
    for (const path of [...files, join(uploads, shared)]) writeFileSync(path, "x");
    writeFileSync(join(EVENTS_DIR, `${task.threadId}.ndjson`), `${JSON.stringify({ type: "session.started", threadId: task.threadId, sessionId: SESSION })}\n`);
    wireLeftovers(store, { defer: () => {} });
    store.removeThreadLeftovers = () => false;
    if (kind === "bot") store.trashTasks(owner.id, [task.threadId], 1);
    else store.trashGroupTasks(owner.id, [task.threadId], 1);
    expect(store.purgeTrashedThread(owner, task.threadId, 2)).toBe(false);
    expect(() => removeOwner(store)).toThrow(/finish removing/);

    const fresh = new Store(selection);
    expect(fresh.trashedThreads()[0]?.task).toMatchObject({ purgingAt: 2, purgeUploads: expect.arrayContaining([UPLOAD, shared]), purgeSessions: [SESSION] });
    expect(files.every((path) => existsSync(path))).toBe(true);
    let busy = true;
    wireLeftovers(fresh, {
      defer: () => {}, threadsReferencing, warn: () => {},
      engineFolders: () => ({ claude: [engine], codex: [], pi: [] }),
      deleteAttachment: (name) => busy ? false : rmSync(join(uploads, name)),
    });
    const trash = createThreadTrash({ store: fresh, now: () => 3 });
    expect(trash.sweep()).toBe(0);
    expect(() => removeOwner(fresh)).toThrow(/finish removing/);
    expect(new Store(selection).trashedThreads()[0]?.task.purgingAt).toBe(2);
    busy = false;
    expect(trash.sweep()).toBe(1);
    expect(trash.sweep()).toBe(0);
    expect(files.some((path) => existsSync(path))).toBe(false);
    expect(removeOwner(fresh)).toBe(true);
    expect(existsSync(join(uploads, shared))).toBe(true);
  });

  describe("an upload that only an unfinished removal still holds", () => {
    const attachmentRefusal = (store: Store) => trashedRequestRefusal({ path: `/api/attachments/${UPLOAD}`, method: "GET", query: new URLSearchParams(), trashed: () => store.trashedThreadIds(), referencing: threadsReferencing, underRemoval: (name) => store.threadsRemovingUpload(name) });

    function interruptedRemoval() {
      const store = new Store(selection);
      const bot = store.createBot({}, { seedMessages: false });
      const task = store.createTask(bot.id, "Stuck")!;
      store.appendMessage(task.threadId, { role: "user", kind: "text", text: `![photo](/api/attachments/${UPLOAD})` });
      mkdirSync(join(DATA_DIR, "attachments"), { recursive: true });
      writeFileSync(join(DATA_DIR, "attachments", UPLOAD), "x");
      wireLeftovers(store, { defer: () => {}, deleteAttachment: () => false });
      store.trashTasks(bot.id, [task.threadId], 1_000_000);
      expect(store.purgeTrashedThread({ kind: "bot", id: bot.id }, task.threadId, 1_000_000 + 31 * DAY)).toBe(false);
      expect(threadsReferencing(UPLOAD)).toEqual([]);
      return { bot, task };
    }

    it("stays out of reach after a restart", () => {
      interruptedRemoval();
      const fresh = new Store(selection);
      expect(existsSync(join(DATA_DIR, "attachments", UPLOAD))).toBe(true);
      expect(attachmentRefusal(fresh)).toBe("no such attachment");
    });

    it("stays readable while a live thread still uses it", () => {
      const { bot } = interruptedRemoval();
      const fresh = new Store(selection);
      const live = fresh.createTask(bot.id, "Live")!;
      fresh.appendMessage(live.threadId, { role: "user", kind: "text", text: `![photo](/api/attachments/${UPLOAD})` });
      expect(attachmentRefusal(fresh)).toBeNull();
    });
  });

  it("still removes the engine sessions when the deferred clean-up never ran, after a restart", () => {
    const home = mkdtempSync(join(tmpdir(), "seira-trash-home-"));
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const task = store.createTask(bot.id, "Sessions")!;
    mkdirSync(EVENTS_DIR, { recursive: true });
    writeFileSync(join(EVENTS_DIR, `${task.threadId}.ndjson`), `${JSON.stringify({ type: "session.started", threadId: task.threadId, sessionId: SESSION })}\n`);
    const session = join(home, ".claude", "projects", "-work", `${SESSION}.jsonl`);
    mkdirSync(join(home, ".claude", "projects", "-work"), { recursive: true });
    writeFileSync(session, "x");
    const box = join(DATA_DIR, "box-uploads", bot.id, task.threadId, "notes.txt");
    mkdirSync(join(DATA_DIR, "box-uploads", bot.id, task.threadId), { recursive: true });
    writeFileSync(box, "x");
    wireLeftovers(store, { defer: () => {}, engineFolders: () => { throw new Error("home is not mounted"); }, warn: () => {} });
    const start = 1_000_000;
    store.trashTasks(bot.id, [task.threadId], start);
    expect(store.purgeTrashedThread({ kind: "bot", id: bot.id }, task.threadId, start + 31 * DAY)).toBe(false);
    expect(existsSync(join(EVENTS_DIR, `${task.threadId}.ndjson`))).toBe(false);
    expect([existsSync(session), existsSync(box)]).toEqual([true, false]);

    const fresh = new Store(selection);
    expect(fresh.trashedTaskByThread(bot.id, task.threadId)?.purgeSessions).toEqual([SESSION]);
    wireLeftovers(fresh, { defer: () => {}, engineFolders: () => engineSessionFolders(DATA_DIR, [{ HOME: home }]) });
    expect(createThreadTrash({ store: fresh, now: () => start + 32 * DAY }).sweep()).toBe(1);
    expect(existsSync(session)).toBe(false);
    expect(fresh.trashedTaskByThread(bot.id, task.threadId)).toBeUndefined();
    rmSync(home, { recursive: true, force: true });
  });
});
