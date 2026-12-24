// From the end of a task that changed files to the person's decision, on a host with real files and a real database.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { planBox } from "../bot-box/plan.ts";
import { DATA_DIR } from "../config.ts";
import type { RequestAuth } from "../request-auth.ts";
import { openRuntimeStore, type RuntimeStore } from "../runtime/store.ts";
import { Store } from "../store.ts";
import type { PlannedTask } from "../subagent-groups/plan.ts";
import type { TaskRunResult } from "../subagent-groups/scheduler.ts";
import { planDigest, stopRestoredGroups, type SubagentGroup } from "../subagent-groups/store.ts";
import { createGroupWorkspaces } from "../subagent-groups/workspaces.ts";
import { BINDING } from "../testing/provider-binding.ts";
import { createSubagentGroupsHost, type SubagentGroupsHost, type SubagentGroupsHostDeps } from "./subagent-groups-host.ts";

vi.mock("../subagent-groups/provider-binding.ts", async (actual) => ({
  ...await actual<typeof import("../subagent-groups/provider-binding.ts")>(),
  createProviderBinder: () => ({ bind: async () => ({ instance: null, binding: BINDING }) }),
}));

const ADA = "p_ada", BO = "p_bo", DAY = 24 * 60 * 60_000;
const asked = (id: string) => ({ kind: "session", scopes: ["admin"], session: { id } }) as unknown as RequestAuth;
const RUNTIME = join(DATA_DIR, "runtime.db"), FILES = join(DATA_DIR, "subagent-groups");
const writer = (id: string, ...writes: string[]): PlannedTask => ({
  id, title: `Task ${id}`, instructions: "Change it.", job: "write", access: "write", writes, after: [],
  selection: { instanceId: "claude", model: "opus" }, approvalMode: "full", provider: BINDING, skipped: [],
});

let root: string, folder: string, now: number;
let ends: Map<string, (result: TaskRunResult) => void>;
let world: { store: Store; host: SubagentGroupsHost; runtime: RuntimeStore; log: string[]; off(): void };

const files = () => createGroupWorkspaces({
  storeDir: FILES, workspacesDir: join(root, "spaces"), dataDir: DATA_DIR,
  box: { view: (request) => ({ plan: planBox({ dataDir: DATA_DIR, home: root, codeRoots: [], engineRoots: [], bridges: [] }, request) }) },
});

/** One start of the server on the same data folder. */
function boot(over: Partial<SubagentGroupsHostDeps> = {}) {
  const store = new Store(() => ({ instanceId: "claude", model: "opus" })), runtime = openRuntimeStore(RUNTIME), log: string[] = [];
  let off = () => {};
  const host = createSubagentGroupsHost({
    groups: runtime.groups, store, onChange: (listener) => { off = store.onChange(listener); }, registry: { get: () => null, onReplaced: () => {} },
    engines: async () => [], standing: () => ({ approvalMode: "full", mayWrite: true }), known: () => true, keysOf: () => "several", proposer: () => ADA, mayPropose: () => true, folder: () => folder, held: () => false, paused: () => false,
    approver: (auth) => (auth.kind === "session" ? auth.session.id : null), mayStop: () => true, language: () => "en", log: (line) => { log.push(line); }, now: () => now,
    workspaces: files(), spending: { start: () => ({ ok: true, count: () => {} }), reached: () => false }, notice: { route: () => null, announce: () => {} },
    run: (run) => new Promise((end) => { ends.set(run.task.id, end); }), ...over,
  });
  world = { store, host, runtime, log, off: () => off() };
  host.start();
  return world;
}
function crash() { world.off(); world.host.stop(); world.runtime.close(); }
function chat() {
  const bot = world.store.createBot({ name: "Scout" });
  return { botId: bot.id, threadId: world.store.createTask(bot.id, "Launch", false)!.threadId };
}
const group = (id: string) => world.host.get(id) as SubagentGroup;
const states = (id: string) => group(id).tasks.map(({ changes }) => changes?.state);
const line = (id: string) => world.store.storedMessages(group(id).chat.threadId).find((message) => message.subagentGroup?.id === id)!.subagentGroup!;
const kept = (id: string, task = "a") => existsSync(join(FILES, id, "kept", task));
const text = () => readFileSync(join(folder, "a.txt"), "utf8");
const decide = (id: string, action: "bring" | "discard" = "bring", by = asked(ADA), task = "a") => world.host.decide(id, task, action, by);

/** Approves tasks, each of which changes the file of its name. */
async function running(at: SubagentGroup["chat"], ...ids: string[]): Promise<string> {
  const { groups } = world.runtime, limits = { group: 5, taskMs: DAY, groupMs: DAY }, tasks = ids.map((id) => writer(id, `${id}.txt`));
  world.host.grants.get(ADA);
  groups.grants.set(ADA, [{ instanceId: "claude" }]);
  const id = crypto.randomUUID();
  groups.insert({ version: 1, id, chat: at, phase: "proposed", limits, digest: planDigest(tasks, limits), createdAt: now, tasks: tasks.map((plan) => ({ plan, status: "queued", starts: 0 })) });
  world.store.appendMessage(at.threadId, { role: "bot", kind: "text", text: "Proposed.", subagentGroup: { id, phase: "proposed", tasks: { total: ids.length, queued: ids.length, running: 0, completed: 0 } } });
  expect(await world.host.approve(id, planDigest(tasks, limits), asked(ADA))).toMatchObject({ ok: true });
  return id;
}
async function writes(id: string, task: string): Promise<void> {
  const spaces = files(), plan = writer(task, `${task}.txt`);
  await spaces.freeze(id, folder);
  const { cwd } = await spaces.openWriter(id, plan);
  writeFileSync(join(cwd, `${task}.txt`), `${task} by the task\n`);
  const { changes } = await spaces.collect(id, plan);
  ends.get(task)!({ ok: true, text: "Changed.", ...(changes ? { changes } : {}) });
}
const over = (id: string) => expect.poll(() => group(id).phase, { timeout: 10_000 }).toBe("delivered");
/** A group whose one task is over, with its change waiting. */
async function waiting(at = chat()): Promise<string> {
  const id = await running(at, "a");
  await writes(id, "a");
  await over(id);
  // What the group no longer needs is removed behind its back.
  await expect.poll(() => readdirSync(join(FILES, id)), { timeout: 10_000 }).toEqual(["kept"]);
  return id;
}

beforeEach(() => {
  rmSync(DATA_DIR, { recursive: true, force: true });
  mkdirSync(DATA_DIR, { recursive: true });
  root = realpathSync(mkdtempSync(join(tmpdir(), "seira-group-changes-")));
  folder = join(root, "project");
  mkdirSync(folder);
  for (const name of ["a", "b"]) writeFileSync(join(folder, `${name}.txt`), `${name}\n`);
  now = Date.now();
  ends = new Map();
});
afterEach(() => { world.host.close(); world.off(); world.runtime.close(); rmSync(root, { recursive: true, force: true }); });

// No other system has a box that a task may change files in.
describe.skipIf(process.platform !== "linux")("the file changes of a group", () => {
  it("wait for the person who approved it, who brings those of each task in or discards them once all tasks are over", async () => {
    boot();
    const at = chat(), id = await running(at, "a", "b");
    await writes(id, "a");
    await expect.poll(() => states(id), { timeout: 10_000 }).toEqual(["kept", undefined]);
    expect(await decide(id)).toEqual({ ok: false, reason: "running" });
    expect(await decide(id, "bring", asked(ADA), "b")).toEqual({ ok: false, reason: "running" });
    expect([world.host.may(group(id), asked(ADA)).changes, line(id).kept]).toEqual([false, undefined]);
    await writes(id, "b");
    await over(id);
    expect(world.store.messagesFor(at.threadId).at(-1)!.text).toContain("bring the changes into the folder or discard them. They are kept for 7 days.");
    expect(line(id)).toMatchObject({ phase: "done", kept: 2 });
    expect(world.host.changes(group(id)).get("a")).toEqual({ state: "kept", files: 1, until: now + 7 * DAY, list: [{ path: "a.txt", change: "changed" }] });
    expect([text(), world.host.may(group(id), asked(ADA)).changes]).toEqual(["a\n", true]);

    expect(await Promise.all([decide(id), decide(id)]), "a second press").toEqual([{ ok: true }, { ok: false, reason: "no_changes" }]);
    expect([text(), states(id), line(id).kept, kept(id)]).toEqual(["a by the task\n", ["brought", "kept"], 1, false]);
    expect(await decide(id, "discard", asked(ADA), "b")).toEqual({ ok: true });
    expect(readFileSync(join(folder, "b.txt"), "utf8")).toBe("b\n");
    expect([states(id), line(id).kept, kept(id, "b"), world.host.may(group(id), asked(ADA)).changes]).toEqual([["brought", "discarded"], undefined, false, false]);
    expect(world.host.changes(group(id)).get("b")).toEqual({ state: "discarded", files: 1 });
    expect(await decide(id, "bring", asked(ADA), "nobody")).toEqual({ ok: false, reason: "no_changes" });
  });

  it("are not for anyone else: another person, an admin among them, or a request that is nobody's own", async () => {
    boot();
    const id = await waiting();
    for (const by of [asked(BO), { kind: "loopback", scopes: ["admin", "client"], trust: "service" } as unknown as RequestAuth]) {
      expect(world.host.may(group(id), by).changes).toBe(false);
      for (const action of ["bring", "discard"] as const) expect(await decide(id, action, by)).toEqual({ ok: false, reason: "not_yours" });
    }
    expect([text(), states(id), kept(id)]).toEqual(["a\n", ["kept"], true]);
  });

  it("do not reach the folder when the person loses the chat while the files are read", async () => {
    let looks = 0;
    boot({ approver: () => (++looks > 2 ? null : ADA) });
    const id = await waiting();
    looks = 1;
    expect(await decide(id)).toEqual({ ok: false, reason: "not_yours" });
    expect([text(), states(id)]).toEqual(["a\n", ["kept"]]);
  });

  it("stay as they are after a conflict or an error, and say which files changed", async () => {
    boot();
    const id = await waiting();
    writeFileSync(join(folder, "a.txt"), "by the person\n");
    expect(await decide(id)).toEqual({ ok: false, reason: "conflict", files: ["a.txt"] });
    expect([text(), states(id), kept(id)]).toEqual(["by the person\n", ["kept"], true]);
    writeFileSync(join(folder, "a.txt"), "a\n");
    const [bytes] = readdirSync(join(FILES, id, "kept", "a", "files"));
    const file = join(FILES, id, "kept", "a", "files", bytes!), was = readFileSync(file);
    writeFileSync(file, "damaged");
    expect(await decide(id)).toEqual({ ok: false, reason: "failed" });
    expect(world.log.join()).toContain("damaged");
    expect([text(), states(id)]).toEqual(["a\n", ["kept"]]);
    writeFileSync(file, was);
    expect(await decide(id)).toEqual({ ok: true });
  });

  it("wait through a restart, and are brought in after it", async () => {
    boot();
    const id = await waiting();
    crash();
    boot();
    // The first look of a new start removes what no group needs.
    const stray = crypto.randomUUID();
    mkdirSync(join(FILES, stray));
    world.host.cancel(await running(chat(), "b"));
    ends.get("b")!({ ok: false, outcome: "provider_error", text: "Stopped." });
    await expect.poll(() => existsSync(join(FILES, stray)), { timeout: 10_000 }).toBe(false);
    expect([states(id), kept(id), line(id).kept]).toEqual([["kept"], true, 1]);
    expect(await decide(id)).toEqual({ ok: true });
    expect(text()).toBe("a by the task\n");
  });

  it("go away 7 days after the group ended, and can't be brought in from that moment", async () => {
    boot();
    const id = await waiting(), ended = now;
    now = ended + 7 * DAY - 1;
    expect(world.host.may(group(id), asked(ADA)).changes).toBe(true);
    now += 1;
    expect(world.host.may(group(id), asked(ADA)).changes).toBe(false);
    expect(await decide(id)).toEqual({ ok: false, reason: "no_changes" });
    expect(world.host.changes(group(id)).get("a")).toEqual({ state: "gone", files: 1 });
    crash();
    boot();
    await expect.poll(() => [states(id), kept(id)], { timeout: 10_000 }).toEqual([["gone"], false]);
    expect(text()).toBe("a\n");
  });

  it.each<[string, string, (at: SubagentGroup["chat"]) => unknown]>([
    ["the chat is deleted", "gone", ({ botId, threadId }) => world.store.deleteTask(botId, threadId)],
    ["the bot is deleted", "gone", ({ botId }) => world.store.deleteBot(botId)],
    ["the person who approved it leaves", "discarded", () => world.host.approverLeft(ADA)],
    ["the server gets a new owner", "discarded", () => world.host.endAll()],
  ])("are removed when %s, and nobody else's are", async (what, state, act) => {
    boot();
    const at = chat(), id = await waiting(at), other = await waiting();
    world.host.approverLeft(BO);
    expect(states(id)).toEqual(["kept"]);
    act(at);
    expect(states(id)).toEqual([state]);
    await expect.poll(() => kept(id), { timeout: 10_000 }).toBe(false);
    if (what.includes("chat") || what.includes("bot")) expect([states(other), kept(other)]).toEqual([["kept"], true]);
    expect(text()).toBe("a\n");
  });

  it("wait while the chat is in the Trash, and can be brought in once it is back", async () => {
    boot();
    const at = chat(), id = await waiting(at), other = await waiting();
    world.store.trashTasks(at.botId, [at.threadId]);
    crash();
    rmSync(join(FILES, other), { recursive: true });
    boot();
    // The look that finds this one also came past the other.
    await expect.poll(() => states(other), { timeout: 10_000 }).toEqual(["gone"]);
    expect([states(id), kept(id)]).toEqual([["kept"], true]);
    world.store.restoreTask(at.botId, at.threadId);
    expect(await decide(id)).toEqual({ ok: true });
  });

  it("are removed at the next start when the chat went away without a word, or when their files did", async () => {
    boot();
    const at = chat(), id = await waiting(at), other = await waiting();
    crash();
    rmSync(join(FILES, other), { recursive: true });
    const store = new Store(() => ({ instanceId: "claude", model: "opus" }));
    store.deleteTask(at.botId, at.threadId);
    boot();
    await expect.poll(() => [states(id), kept(id), states(other)], { timeout: 10_000 }).toEqual([["gone"], false, ["gone"]]);
  });

  it("are not written from a chat that may not change files, into another folder, or on a server that is held", async () => {
    let mayWrite = true, held = false;
    boot({ standing: () => ({ approvalMode: "full", mayWrite }), held: () => held });
    const id = await waiting(), project = folder;
    mayWrite = false;
    expect(await decide(id)).toEqual({ ok: false, reason: "no_writes" });
    mayWrite = true;
    folder = join(root, "other");
    mkdirSync(folder);
    writeFileSync(join(folder, "a.txt"), "a\n");
    expect(await decide(id)).toEqual({ ok: false, reason: "folder_changed" });
    expect(text()).toBe("a\n");
    folder = project;
    held = true;
    for (const action of ["bring", "discard"] as const) expect(await decide(id, action)).toEqual({ ok: false, reason: "held" });
    expect(world.host.may(group(id), asked(ADA)).changes).toBe(false);
    held = false;
    expect([text(), states(id)]).toEqual(["a\n", ["kept"]]);
  });

  it("stay on a server that is held, also past their time", async () => {
    boot();
    const id = await waiting();
    now += 8 * DAY;
    crash();
    let held = true, looks = 0;
    boot({ held: () => { looks += 1; return held; } });
    // The start asks once, and the first look again.
    await expect.poll(() => looks, { timeout: 10_000 }).toBeGreaterThan(1);
    expect([states(id), kept(id)]).toEqual([["kept"], true]);
    held = false;
    crash();
    boot();
    await expect.poll(() => [states(id), kept(id)], { timeout: 10_000 }).toEqual([["gone"], false]);
  });

  it("stay while another task of the group still runs, however long ago it was made", async () => {
    boot();
    const id = await running(chat(), "a", "b");
    await writes(id, "a");
    await expect.poll(() => states(id), { timeout: 10_000 }).toEqual(["kept", undefined]);
    now += 8 * DAY;
    await expect.poll(() => group(id).tasks[1]!.status, { timeout: 10_000 }).not.toBe("running");
    expect(states(id)[0]).toBe("kept");
    ends.get("b")!({ ok: false, outcome: "provider_error", text: "Stopped." });
  });

  it("go away alone when their list is damaged, and stay when it can't be read now", async () => {
    boot();
    const id = await running(chat(), "a", "b");
    for (const task of ["a", "b"]) await writes(id, task);
    await over(id);
    const unread = await waiting();
    crash();
    const list = (group: string, task: string) => join(FILES, group, "kept", task, "manifest.json");
    writeFileSync(list(id, "b"), "{");
    const was = readFileSync(list(unread, "a"));
    rmSync(list(unread, "a"));
    mkdirSync(list(unread, "a"));
    boot();
    await expect.poll(() => [states(id), kept(id, "b")], { timeout: 10_000 }).toEqual([["kept", "gone"], false]);
    expect([kept(id), states(unread), kept(unread)]).toEqual([true, ["kept"], true]);
    expect(world.host.changes(group(unread)).get("a")).toEqual({ state: "kept", files: 1, until: expect.any(Number) });
    expect(await decide(unread)).toEqual({ ok: false, reason: "failed" });
    rmSync(list(unread, "a"), { recursive: true });
    writeFileSync(list(unread, "a"), was);
    expect(await decide(unread)).toEqual({ ok: true });
  });

  it("are called brought in once they are, also when that could not be stored, and whatever is pressed next", async () => {
    boot();
    const ids = [await waiting(), await waiting()];
    vi.spyOn(world.runtime.groups, "change").mockImplementation(() => { throw new Error("the disk is full"); });
    expect(await decide(ids[0]!)).toEqual({ ok: true });
    expect(await decide(ids[1]!), "the same change is there already").toEqual({ ok: true });
    expect([text(), states(ids[0]!), world.log.join().includes("the disk is full")]).toEqual(["a by the task\n", ["kept"], true]);
    expect(world.host.changes(group(ids[0]!)).get("a")).toEqual({ state: "brought", files: 1 });
    vi.restoreAllMocks();
    expect(await decide(ids[0]!, "discard")).toEqual({ ok: true });
    expect([text(), states(ids[0]!), kept(ids[0]!)]).toEqual(["a by the task\n", ["brought"], false]);
    crash();
    boot();
    await expect.poll(() => [states(ids[1]!), kept(ids[1]!)], { timeout: 10_000 }).toEqual([["brought"], false]);
  });

  it("name the files that were not brought in once the others are", async () => {
    boot();
    const id = await waiting(), list = join(FILES, id, "kept", "a", "manifest.json"), stored = JSON.parse(readFileSync(list, "utf8"));
    stored.blocked = Array.from({ length: 25 }, (_, index) => ({ path: `link-${index + 10}`, change: "added", reason: "link" }));
    writeFileSync(list, JSON.stringify(stored));
    expect(await decide(id)).toEqual({ ok: true });
    expect(world.host.changes(group(id)).get("a")).toEqual({ state: "brought", files: 1, skipped: { files: 25, paths: stored.blocked.slice(0, 20).map(({ path }: { path: string }) => path) } });
  });

  describe("that a crash cut", () => {
    /** What a crash leaves right after it wrote the task's version. */
    function cut(id: string): void {
      const place = join(FILES, id, "kept", "a"), [{ path, before, after }] = JSON.parse(readFileSync(join(place, "manifest.json"), "utf8")).changes;
      mkdirSync(join(place, "undo"));
      writeFileSync(join(place, "undo", "0"), "a\n");
      writeFileSync(join(place, "undo", "journal.json"), JSON.stringify({ version: 1, folder, made: [], steps: [{ path, before, after, saved: "0", temp: ".seira-x.tmp", mode: 0o644, uid: 0, gid: 0 }] }));
      writeFileSync(join(folder, "a.txt"), "a by the task\n");
    }

    it("are undone at the next start, and wait again", async () => {
      boot();
      const id = await waiting();
      crash();
      cut(id);
      boot();
      await expect.poll(text, { timeout: 10_000 }).toBe("a\n");
      expect(states(id)).toEqual(["kept"]);
      expect(await decide(id)).toEqual({ ok: true });
      expect(text()).toBe("a by the task\n");
    });

    it("say so on the card, and a decision first puts the files back", async () => {
      boot();
      const id = await waiting();
      cut(id);
      expect(world.host.changes(group(id)).get("a")).toMatchObject({ state: "kept", cut: true });
      expect(await decide(id, "discard")).toEqual({ ok: true });
      expect([text(), states(id), kept(id)]).toEqual(["a\n", ["discarded"], false]);
    });

    it("are not called discarded or brought in while a file can't be put back", async () => {
      boot();
      const id = await waiting();
      cut(id);
      renameSync(folder, `${folder}-away`);
      for (const action of ["bring", "discard"] as const) expect(await decide(id, action)).toEqual({ ok: false, reason: "partly", files: ["a.txt"] });
      expect([states(id), kept(id)]).toEqual([["kept"], true]);
      renameSync(`${folder}-away`, folder);
      expect(await decide(id, "discard")).toEqual({ ok: true });
      expect(text()).toBe("a\n");
    });

    it("are never called discarded or gone while a file is not put back, and are once it is, with the files that stay named", async () => {
      boot();
      const id = await waiting(), journal = join(FILES, id, "kept", "a", "undo", "journal.json");
      cut(id);
      const was = readFileSync(journal, "utf8");
      writeFileSync(journal, was.replace('"version":1', '"version":9'));
      expect(await decide(id, "discard")).toEqual({ ok: false, reason: "partly", files: ["a.txt"] });
      expect(states(id)).toEqual(["kept"]);
      world.host.approverLeft(ADA);
      await expect.poll(() => world.log.join(), { timeout: 10_000 }).toContain("were not removed");
      expect([states(id), text(), world.host.changes(group(id)).get("a")]).toEqual([["undoing"], "a by the task\n", { state: "undoing", files: 1 }]);
      expect(await decide(id)).toEqual({ ok: false, reason: "no_changes" });
      crash();
      writeFileSync(journal, was);
      writeFileSync(join(folder, "a.txt"), "newer\n");
      boot();
      await expect.poll(() => world.host.changes(group(id)).get("a"), { timeout: 10_000 }).toEqual({ state: "gone", files: 1, left: { files: 1, paths: ["a.txt"] } });
      expect([states(id), kept(id), text()]).toEqual([["gone"], false, "newer\n"]);
    });

    it("are not called gone when their time is up before they are undone", async () => {
      boot();
      const id = await waiting();
      cut(id);
      now += 8 * DAY;
      expect(world.host.changes(group(id)).get("a")).toEqual({ state: "undoing", files: 1 });
    });

    it("add the files of a later try to the ones that are named already", async () => {
      boot();
      const id = await waiting();
      world.runtime.groups.change(id, ({ tasks }) => { tasks[0]!.changes!.left = { files: 30, paths: ["earlier.txt"] }; return true; });
      cut(id);
      writeFileSync(join(folder, "a.txt"), "newer\n");
      expect(await decide(id, "discard")).toEqual({ ok: true });
      expect(world.host.changes(group(id)).get("a")!.left).toEqual({ files: 31, paths: ["earlier.txt", "a.txt"] });
    });

    it("are undone by the first look alone, as a later one can come while the files are written", async () => {
      boot();
      const id = await waiting(), others = [await waiting(), await waiting()];
      cut(id);
      for (const [index, task] of ["b", "c"].entries()) {
        // A look that finds this one came past the cut one too.
        rmSync(join(FILES, others[index]!), { recursive: true });
        await over(await running(chat(), task).then((run) => { world.host.cancel(run); ends.get(task)?.({ ok: false, outcome: "provider_error", text: "Stopped." }); return run; }));
        await expect.poll(() => states(others[index]!), { timeout: 10_000 }).toEqual(["gone"]);
        expect(text()).toBe("a by the task\n");
      }
    });

    it("are not taken for the ones that are on their way into the folder now", async () => {
      let id = "";
      const seen: unknown[] = [];
      boot({ approver: () => {
        if (id && existsSync(join(FILES, id, "kept", "a", "undo", "journal.json"))) seen.push(world.host.changes(group(id)).get("a")!.cut);
        return ADA;
      } });
      const waits = await waiting();
      id = waits;
      expect(await decide(id)).toEqual({ ok: true });
      expect(seen).toEqual([undefined]);
    });

    it.each<[string, (id: string) => unknown, string]>([["discards them", (id) => decide(id, "discard"), "discarded"], ["is gone", () => world.host.approverLeft(ADA), "discarded"]])("leave a file that the person changed since, name it and keep its old version when the person %s", async (_what, act, state) => {
      boot();
      const id = await waiting();
      cut(id);
      writeFileSync(join(folder, "a.txt"), "newer\n");
      await act(id);
      await expect.poll(() => world.host.changes(group(id)).get("a"), { timeout: 10_000 }).toEqual({ state, files: 1, left: { files: 1, paths: ["a.txt"] } });
      const [name] = readdirSync(join(FILES, "saved"));
      expect([text(), readFileSync(join(FILES, "saved", name!, "a.txt"), "utf8")]).toEqual(["newer\n", "a\n"]);
    });
  });

  it("keep their group past the 30 days of the others, are not in a restored one, and are found past a damaged group", async () => {
    boot();
    const id = await waiting(), { groups } = world.runtime, damaged = await waiting();
    expect(groups.prune(now + DAY)).toBe(0);
    const db = new DatabaseSync(RUNTIME);
    try {
      db.prepare("UPDATE subagent_groups SET json = '{' WHERE id = ?").run(damaged);
      expect(groups.keptIds()).toEqual([id]);
      stopRestoredGroups(db, now);
    } finally { db.close(); }
    expect([states(id), groups.keptIds()]).toEqual([["gone"], []]);
    expect(groups.prune(now + DAY)).toBe(2);
  });
});
