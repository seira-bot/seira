import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { keyTail, nodeDisk, WHATSAPP_AGENT_FILE, WHATSAPP_AGENT_KEY_FILE, WHATSAPP_AGENT_UNDO_MS, WhatsAppAgentStore } from "./store.ts";
import type { WhatsAppAgentDisk, WhatsAppAgentRecord } from "./store.ts";

const CONN = "c0ffee".padEnd(32, "0");

/** The real disk, with one kind of step failing on demand. */
class FailingDisk implements WhatsAppAgentDisk {
  failing: keyof WhatsAppAgentDisk | null = null;
  steps: string[] = [];
  private run<T>(step: keyof WhatsAppAgentDisk, go: () => T, logged = true): T {
    if (logged) this.steps.push(step);
    if (this.failing === step) throw Object.assign(new Error(`EIO: ${step}`), { code: "EIO" });
    return go();
  }
  read = (path: string) => this.run("read", () => nodeDisk.read(path), false);
  exists = (path: string) => this.run("exists", () => nodeDisk.exists(path), false);
  list = (dir: string) => this.run("list", () => nodeDisk.list(dir), false);
  mkdir = (dir: string) => this.run("mkdir", () => nodeDisk.mkdir(dir));
  create = (path: string, data: string | Buffer, mode: number) => this.run("create", () => nodeDisk.create(path, data, mode));
  sync = (path: string) => this.run("sync", () => nodeDisk.sync(path));
  rename = (from: string, to: string) => this.run("rename", () => nodeDisk.rename(from, to));
  unlink = (path: string) => this.run("unlink", () => nodeDisk.unlink(path));
  syncEntry = (path: string) => this.run("syncEntry", () => nodeDisk.syncEntry(path));
}

const dir = () => mkdtempSync(join(tmpdir(), "seira-wa-store-"));
const record = (botId: string, extra: Partial<WhatsAppAgentRecord> = {}): WhatsAppAgentRecord => ({
  botId, key: `test-key-${botId}-1234`, keyTail: keyTail(`test-key-${botId}-1234`), state: "checking", count: 0, connectedAt: 1, ...extra,
});

function fakeTimers() {
  const jobs: { run: () => void; ms: number; cleared: boolean }[] = [];
  return {
    jobs,
    setTimer: (run: () => void, ms: number) => { const job = { run, ms, cleared: false }; jobs.push(job); return job; },
    clearTimer: (timer: unknown) => { (timer as { cleared: boolean }).cleared = true; },
    fire: () => { for (const job of jobs) if (!job.cleared) job.run(); },
  };
}

describe("WhatsAppAgentStore", () => {
  it("seals the file and the key with mode 0600 and reads it back in a new instance", () => {
    const data = dir();
    new WhatsAppAgentStore(data).put(record("bot-a", { creatorId: "user:1000001", offset: "9223372036854775807" }));
    for (const name of [WHATSAPP_AGENT_FILE, WHATSAPP_AGENT_KEY_FILE]) expect(statSync(join(data, name)).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(data, WHATSAPP_AGENT_FILE)).toString("latin1")).not.toContain("test-key-bot-a-1234");
    const again = new WhatsAppAgentStore(data).get("bot-a");
    expect(again).toMatchObject({ key: "test-key-bot-a-1234", creatorId: "user:1000001", offset: "9223372036854775807" });
    expect(typeof again?.offset).toBe("string");
  });

  it("puts, patches and removes", () => {
    const store = new WhatsAppAgentStore(dir());
    store.put(record("a"));
    store.put(record("a", { state: "connected" }));
    store.put(record("b"));
    expect(store.list()).toHaveLength(2);
    expect(store.patch("a", { state: "key_rejected", threadId: "t1" })).toMatchObject({ botId: "a", state: "key_rejected", threadId: "t1" });
    expect(store.patch("none", { count: 1 })).toBeNull();
    expect(store.remove("a")?.botId).toBe("a");
    expect(store.get("a")).toBeNull();
    expect(store.remove("a")).toBeNull();
  });

  it("removes with Undo and restores inside the window", () => {
    const timers = fakeTimers();
    const data = dir();
    const store = new WhatsAppAgentStore(data, timers);
    store.put(record("a"));
    expect(store.removeForUndo("a")?.botId).toBe("a");
    expect(timers.jobs[0]!.ms).toBe(WHATSAPP_AGENT_UNDO_MS);
    expect(new WhatsAppAgentStore(data).get("a")).toBeNull();
    expect(store.restore("a")?.botId).toBe("a");
    expect(new WhatsAppAgentStore(data).get("a")).not.toBeNull();
    expect(store.restore("a")).toBeNull();
  });

  it("keeps no pending replies in the Undo slot", () => {
    const data = dir();
    const store = new WhatsAppAgentStore(data, fakeTimers());
    store.put({ ...record("a"), pending: [{ id: "w1", sent: 1 }], uncertain: ["w0"] });
    expect(new WhatsAppAgentStore(data).get("a")?.pending).toEqual([{ id: "w1", sent: 1 }]);
    store.removeForUndo("a");
    expect(store.restore("a")).toMatchObject({ uncertain: ["w0"] });
    expect(store.get("a")?.pending).toBeUndefined();
    expect(new WhatsAppAgentStore(data).get("a")?.pending).toBeUndefined();
  });

  it("drops the Undo slot when the timer fires", () => {
    const timers = fakeTimers();
    const store = new WhatsAppAgentStore(dir(), timers);
    store.put(record("a"));
    store.removeForUndo("a");
    timers.fire();
    expect(store.restore("a")).toBeNull();
    expect(store.get("a")).toBeNull();
  });

  it("keeps one Undo slot per bot", () => {
    const timers = fakeTimers();
    const store = new WhatsAppAgentStore(dir(), timers);
    store.put(record("a"));
    store.put(record("b"));
    store.removeForUndo("a");
    store.removeForUndo("b");
    expect(store.canUndo("a")).toBe(true);
    expect(store.canUndo("b")).toBe(true);
    timers.jobs[0]!.run();
    expect(store.canUndo("a")).toBe(false);
    expect(store.canUndo("b")).toBe(true);
    expect(store.restore("b")?.botId).toBe("b");
    expect(store.restore("a")).toBeNull();
    expect(store.canUndo("b")).toBe(false);
  });

  it("restores two bots removed within the window", () => {
    const store = new WhatsAppAgentStore(dir(), fakeTimers());
    store.put(record("a"));
    store.put(record("b"));
    store.removeForUndo("a");
    store.removeForUndo("b");
    expect(store.restore("a")?.botId).toBe("a");
    expect(store.restore("b")?.botId).toBe("b");
    expect(store.list()).toHaveLength(2);
  });

  it("remove clears only that bot's slot", () => {
    const store = new WhatsAppAgentStore(dir(), fakeTimers());
    store.put(record("a"));
    store.put(record("b"));
    store.removeForUndo("a");
    store.removeForUndo("b");
    store.put(record("a"));
    store.remove("a");
    expect(store.canUndo("a")).toBe(false);
    expect(store.canUndo("b")).toBe(true);
  });

  it("includes a key waiting in an Undo slot in the secrets", () => {
    const store = new WhatsAppAgentStore(dir(), fakeTimers());
    store.put(record("a", { creatorId: "user:1000001", threadCreatorId: "user:1000001" }));
    store.removeForUndo("a");
    expect(store.secretValues().sort()).toEqual(["test-key-a-1234", "user:1000001"]);
  });

  it("ends a connection's grants before it forgets the record, and keeps no person in the Undo copy", () => {
    const data = dir();
    const store = new WhatsAppAgentStore(data, fakeTimers());
    store.put(record("a", { connection: CONN, creatorId: "user:1000001", state: "connected", threadId: "t1", threadCreatorId: "user:1000001" }));
    store.grant(CONN, "user:1000001");
    expect(store.granted(CONN, "user:1000001")).toBe(true);
    store.removeForUndo("a");
    expect(store.granted(CONN, "user:1000001")).toBe(false);
    expect(store.restore("a")).toMatchObject({ connection: CONN, state: "waiting_first_message", threadCreatorId: "user:1000001" });
    expect(new WhatsAppAgentStore(data).get("a")?.creatorId).toBeUndefined();
    expect(store.granted(CONN, "user:1000001")).toBe(false);
  });

  it("revokes the grants even when the record cannot be forgotten, and keeps the Undo when a restore cannot be saved", () => {
    const data = dir();
    const disk = new FailingDisk();
    const store = new WhatsAppAgentStore(data, { ...fakeTimers(), disk });
    store.put(record("a", { connection: CONN, creatorId: "user:1000001" }));
    store.put(record("b"));
    store.grant(CONN, "user:1000001");
    disk.failing = "rename";
    expect(() => store.removeForUndo("a")).toThrow();
    expect(store.granted(CONN, "user:1000001")).toBe(false);
    expect(new WhatsAppAgentStore(data).get("a")?.creatorId).toBe("user:1000001");
    disk.failing = null;
    store.removeForUndo("a");
    disk.failing = "rename";
    expect(() => store.restore("a")).toThrow();
    expect(store.canUndo("a")).toBe(true);
    disk.failing = null;
    expect(store.restore("a")?.botId).toBe("a");
  });

  it("syncs a grant and its folder before it counts, and a revocation's folder after the delete", () => {
    const disk = new FailingDisk();
    const store = new WhatsAppAgentStore(dir(), { disk });
    disk.steps = [];
    store.grant(CONN, "user:1000001");
    expect(disk.steps).toEqual(["mkdir", "syncEntry", "create", "sync", "rename", "syncEntry"]);
    disk.steps = [];
    expect(store.revoke(CONN)).toBe(true);
    expect(disk.steps).toEqual(["unlink", "syncEntry"]);
    store.grant(CONN, "user:1000001");
    disk.failing = "syncEntry";
    expect(store.revoke(CONN)).toBe(false);
  });

  it("answers no grant when the grant cannot be checked, and does not call it gone", () => {
    const disk = new FailingDisk();
    const store = new WhatsAppAgentStore(dir(), { disk });
    store.grant(CONN, "user:1000001");
    disk.failing = "exists";
    expect(store.granted(CONN, "user:1000001")).toBe(false);
    expect(store.grantGone(CONN, "user:1000001")).toBe(false);
    disk.failing = null;
    expect(store.grantGone(CONN, "user:1000002")).toBe(true);
  });

  it("never makes a new key when the key file cannot be read", () => {
    const disk = new FailingDisk();
    const data = dir();
    const store = new WhatsAppAgentStore(data, { disk });
    store.put(record("a"));
    const key = readFileSync(join(data, WHATSAPP_AGENT_KEY_FILE), "utf8");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    disk.failing = "read";
    expect(() => new WhatsAppAgentStore(data, { disk }).put(record("b"))).toThrow();
    disk.failing = null;
    warn.mockRestore();
    expect(readFileSync(join(data, WHATSAPP_AGENT_KEY_FILE), "utf8")).toBe(key);
    expect(new WhatsAppAgentStore(data).get("a")?.botId).toBe("a");
  });

  it("keeps a reply part marked as going out, and holds the person of a kept conversation as a secret", () => {
    const folder = dir();
    const store = new WhatsAppAgentStore(folder, fakeTimers());
    store.put(record("a", { threadId: "t1", threadCreatorId: "user:1000002", pending: [{ id: "wamid.A", sent: 1, sending: true }] }));
    expect(new WhatsAppAgentStore(folder).get("a")?.pending).toEqual([{ id: "wamid.A", sent: 1, sending: true }]);
    expect(store.secretValues().sort()).toEqual(["test-key-a-1234", "user:1000002"]);
  });

  it("counts inbound messages and resets on a new day", () => {
    const store = new WhatsAppAgentStore(dir());
    store.put(record("a"));
    const day1 = new Date(2026, 11, 9, 10).getTime();
    store.noteInbound("a", day1);
    store.noteInbound("a", day1 + 1000);
    expect(store.get("a")).toMatchObject({ count: 2, countDay: "2026-12-09", lastMessageAt: day1 + 1000 });
    store.noteInbound("a", new Date(2026, 11, 10, 1).getTime());
    expect(store.get("a")).toMatchObject({ count: 1, countDay: "2026-12-10" });
  });

  it("lists keys and creator ids as secrets", () => {
    const store = new WhatsAppAgentStore(dir());
    store.put(record("a", { creatorId: "user:1000001" }));
    store.put(record("b"));
    expect(store.secretValues().sort()).toEqual(["test-key-a-1234", "test-key-b-1234", "user:1000001"].sort());
  });

  it("keeps the saved agents and their grants when one read fails, and tries again on the next read", () => {
    const data = dir();
    const disk = new FailingDisk();
    const first = new WhatsAppAgentStore(data, { disk });
    first.put(record("a", { connection: CONN, creatorId: "user:1000001" }));
    first.put(record("b"));
    first.grant(CONN, "user:1000001");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const store = new WhatsAppAgentStore(data, { disk });
    disk.failing = "read";
    expect(store.list()).toEqual([]);
    expect(() => store.put(record("c"))).toThrow();
    expect(() => store.patch("a", { count: 5 })).toThrow();
    expect(() => store.remove("a")).toThrow();
    expect(() => store.removeForUndo("a")).toThrow();
    store.pruneGrants();
    expect(store.granted(CONN, "user:1000001")).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).not.toContain("EIO");
    disk.failing = null;
    store.put(record("c"));
    expect(store.list().map((item) => item.botId).sort()).toEqual(["a", "b", "c"]);
    expect(new WhatsAppAgentStore(data).get("a")?.creatorId).toBe("user:1000001");
    store.pruneGrants();
    expect(store.granted(CONN, "user:1000001")).toBe(true);
    warn.mockRestore();
  });

  it("logs when the grants of a removed connection cannot all be ended", () => {
    const disk = new FailingDisk();
    const store = new WhatsAppAgentStore(dir(), { ...fakeTimers(), disk });
    store.put(record("a", { connection: CONN }));
    store.put(record("b", { connection: "d".repeat(32) }));
    store.grant(CONN, "user:1000001");
    store.grant("d".repeat(32), "user:1000002");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    disk.failing = "list";
    store.remove("a");
    store.removeForUndo("b");
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it("warns once, with no contents, when the file cannot be opened", () => {
    const data = dir();
    new WhatsAppAgentStore(data).put(record("a"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const store = new WhatsAppAgentStore(join(data));
    rmSync(join(data, WHATSAPP_AGENT_KEY_FILE));
    expect(store.list()).toEqual([]);
    expect(store.list()).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).not.toContain("test-key");
    warn.mockRestore();
  });
});
