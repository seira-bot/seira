import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, type PathLike } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR, EVENTS_DIR } from "./config.ts";
import type { ModelSelection } from "./contracts.ts";
import { createDeleteLeftovers, engineSessionFolders } from "./host/delete-leftovers.ts";
import { Store } from "./store.ts";
import { createThreadTrash } from "./thread-trash.ts";

const refused = vi.hoisted(() => new Map<string, "read" | "delete">());

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const refuse = (path: PathLike, action: "read" | "delete" = "read") => {
    if (refused.get(String(path)) === action) throw Object.assign(new Error("EACCES: injected failure"), { code: "EACCES" });
  };
  const readdirSync = ((path: PathLike, ...rest: unknown[]) => { refuse(path); return (actual.readdirSync as (...args: unknown[]) => unknown)(path, ...rest); }) as typeof actual.readdirSync;
  const lstatSync = ((path: PathLike, ...rest: unknown[]) => { refuse(path); return (actual.lstatSync as (...args: unknown[]) => unknown)(path, ...rest); }) as typeof actual.lstatSync;
  const unlinkSync: typeof actual.unlinkSync = (path) => { refuse(path, "delete"); actual.unlinkSync(path); };
  const replaced = { readdirSync, lstatSync, unlinkSync };
  return { ...actual, ...replaced, default: { ...actual, ...replaced } };
});

const selection = (): ModelSelection => ({ instanceId: "claude", model: "default" });
const DAY = 24 * 60 * 60 * 1000;
const SESSION = "11111111-1111-4111-8111-111111111111";

function wireLeftovers(store: Store, home: string): void {
  createDeleteLeftovers({
    dataDir: DATA_DIR,
    store,
    threadsReferencing: () => [],
    keptAttachments: () => new Set(),
    deleteAttachment: (name) => rmSync(join(DATA_DIR, "attachments", name)),
    engineFolders: () => engineSessionFolders(DATA_DIR, [{ HOME: home }]),
    layers: { journalFile: (layer) => join(DATA_DIR, "memory-journal", `${layer}.ndjson`), forget: () => {} },
    defer: () => {},
    warn: () => {},
  });
}

describe("a removal from the Trash whose files cannot be read", () => {
  beforeEach(() => {
    refused.clear();
    rmSync(DATA_DIR, { recursive: true, force: true });
  });

  it("keeps the thread until a later sweep removes every file", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const home = mkdtempSync(join(tmpdir(), "seira-trash-io-"));
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const task = store.createTask(bot.id, "Unreadable")!;
    const events = join(EVENTS_DIR, `${task.threadId}.ndjson`);
    mkdirSync(EVENTS_DIR, { recursive: true });
    writeFileSync(events, `${JSON.stringify({ type: "session.started", threadId: task.threadId, sessionId: SESSION })}\n`);
    const sessions = join(home, ".claude", "projects", "-work");
    mkdirSync(sessions, { recursive: true });
    writeFileSync(join(sessions, `${SESSION}.jsonl`), "x");
    const boxes = join(DATA_DIR, "box-uploads");
    mkdirSync(join(boxes, bot.id, task.threadId), { recursive: true });
    writeFileSync(join(boxes, bot.id, task.threadId, "notes.txt"), "x");
    wireLeftovers(store, home);
    const start = 1_000_000;
    store.trashTasks(bot.id, [task.threadId], start);
    refused.set(sessions, "read").set(boxes, "read").set(events, "delete");

    expect(store.purgeTrashedThread({ kind: "bot", id: bot.id }, task.threadId, start + 31 * DAY)).toBe(false);
    expect([existsSync(join(sessions, `${SESSION}.jsonl`)), existsSync(join(boxes, bot.id, task.threadId)), existsSync(events)]).toEqual([true, true, true]);
    expect(store.trashedTaskByThread(bot.id, task.threadId)?.purgeSessions).toEqual([SESSION]);

    refused.clear();
    const fresh = new Store(selection);
    wireLeftovers(fresh, home);
    expect(createThreadTrash({ store: fresh, now: () => start + 32 * DAY }).sweep()).toBe(1);
    expect([existsSync(join(sessions, `${SESSION}.jsonl`)), existsSync(join(boxes, bot.id, task.threadId)), existsSync(events)]).toEqual([false, false, false]);
    expect(fresh.trashedTaskByThread(bot.id, task.threadId)).toBeUndefined();
    rmSync(home, { recursive: true, force: true });
  });
});
