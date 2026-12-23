import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it } from "vitest";

import { launchVerificationServer, verificationServerEnvironment } from "../scripts/control-seira.ts";
import { waitForExit } from "./testing/cleanup.ts";

const root = fileURLToPath(new URL("..", import.meta.url));

/** One conversation of a test: where to send, and the line sent there. */
interface Chat { path: string; threadId: string; text: string; sendId: string }

/** A real server on the fake engine that can crash and start again on the same data folder. Until `finish()`, a turn
 * runs until `open()` lets its direct thread finish. */
async function crashable() {
  const fixture = await launchVerificationServer();
  const { url, dataDir, logPath } = fixture.info;
  const promptLog = join(dataDir, "prompts.jsonl");
  const finishAll = join(dataDir, "finish-all");
  let server: ChildProcess | undefined = fixture.child;

  const api = async (method: string, path: string, body: unknown, status: number, headers: Record<string, string> = {}) => {
    const response = await fetch(`${url}${path}`, {
      method, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
    });
    const result = await response.json() as any;
    expect(response.status, JSON.stringify(result)).toBe(status);
    return result;
  };
  const send = (chat: Chat, status = 202, text = chat.text, headers?: Record<string, string>) =>
    api("POST", `${chat.path}/messages`, { text, threadId: chat.threadId, sendId: chat.sendId }, status, headers);
  const messages = async (chat: Chat) =>
    (await (await fetch(`${url}/api/threads/${chat.threadId}/messages?limit=100`)).json() as any).messages as any[];
  const bot = async (name: string) => (await api("POST", "/api/bots", { name }, 201)).bot;
  const chat = (path: string, threadId: string, key: string): Chat => ({ path, threadId, text: `Question ${key}`, sendId: `resend_restart_${key}` });

  const wrapper = join(dataDir, "resend-claude.mjs");
  writeFileSync(wrapper, [
    "#!/usr/bin/env node",
    'import { existsSync } from "node:fs";',
    'import { basename, join } from "node:path";',
    `process.env.FAKE_CLAUDE_MODE = existsSync(${JSON.stringify(finishAll)}) ? "happy" : "slow";`,
    `process.env.FAKE_CLAUDE_SLOW_FINISH_GATE = join(${JSON.stringify(dataDir)}, basename(process.cwd()) + ".gate");`,
    `process.env.FAKE_CLAUDE_PROMPTS = ${JSON.stringify(promptLog)};`,
    'process.stdin.on("end", () => process.exit(0));',
    `await import(${JSON.stringify(pathToFileURL(join(root, "server/testing/fake-claude-cli.ts")).href)});`,
  ].join("\n"), { mode: 0o700 });
  await api("PATCH", "/api/instances/claude", { cli: wrapper }, 200);

  return {
    api, send, messages, bot, chat,
    finish: (on: boolean) => { if (on) writeFileSync(finishAll, ""); else rmSync(finishAll, { force: true }); },
    open: (threadId: string) => writeFileSync(join(dataDir, `${threadId}.gate`), "finish"),
    direct: async (key: string) => {
      const made = await bot(key);
      return chat(`/api/bots/${made.id}`, made.threadId, key);
    },
    room: async (key: string, memberId?: string, asked?: string) => {
      const member = memberId ?? (await bot(`${key} member`)).id;
      const { group } = await api("POST", "/api/groups", {
        name: key, memberIds: [member], setup: { bulletin: "", defaultResponder: asked ? { kind: "mentions" } : { kind: "member", botId: member } },
      }, 201);
      const made = chat(`/api/groups/${group.id}`, group.threadId, key);
      return asked ? { ...made, text: `@${asked} ${made.text}` } : made;
    },
    lines: async (one: Chat) => (await messages(one)).filter((message) => message.sendId === one.sendId),
    /** Turns, since the last crash, whose prompt asks the chat's own words. */
    turns: (one: Chat): number => {
      try { return readFileSync(promptLog, "utf8").split("\n").filter((line) => line.includes(one.text)).length; }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0; throw error; }
    },
    settled: async () => {
      const { bots } = await (await fetch(`${url}/api/bots`)).json() as { bots: Array<{ busy?: boolean }> };
      return bots.every((one) => !one.busy);
    },
    crash: async (signal: "SIGKILL" | "SIGTERM" = "SIGKILL") => {
      await waitForExit(server, { signal, graceMs: 20_000 });
      writeFileSync(promptLog, "");
    },
    /** No signal lands between the save of a message and the start of its turn, so take away what the turn left: the
     * disk is then as a stop at that point leaves it. */
    undoTurns: (chats: Chat[]) => {
      const saved = new DatabaseSync(join(dataDir, "messages.db"));
      const work = new DatabaseSync(join(dataDir, "runtime.db"));
      try {
        for (const one of chats) {
          const line = saved.prepare("SELECT rowid AS row, id FROM messages WHERE thread_id = ? AND json_extract(json, '$.sendId') = ?")
            .get(one.threadId, one.sendId) as { row: number; id: string };
          saved.prepare("DELETE FROM messages WHERE thread_id = ? AND rowid > ?").run(one.threadId, line.row);
          saved.prepare("UPDATE messages SET json = json_remove(json, '$.requestPending', '$.reactions') WHERE thread_id = ? AND id = ?").run(one.threadId, line.id);
          saved.prepare("UPDATE thread_state SET active_leaf_id = ? WHERE thread_id = ?").run(line.id, one.threadId);
          expect(work.prepare("DELETE FROM assignments WHERE assignee_thread_id = ?").run(one.threadId).changes).toBe(1);
        }
      } finally { saved.close(); work.close(); }
    },
    start: async () => {
      const log = openSync(logPath, "a", 0o600);
      server = spawn(process.execPath, ["--experimental-strip-types", join(root, "server/index.ts")], {
        cwd: root, env: verificationServerEnvironment(process.env, dataDir, Number(new URL(url).port)), stdio: ["ignore", log, log],
      });
      closeSync(log);
      await expect.poll(async () => {
        expect(server?.exitCode, `see ${logPath}`).toBeNull();
        try { return (await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1_000) })).ok; } catch { return false; }
      }, { timeout: 30_000 }).toBe(true);
    },
    browser: { origin: url },
    close: async () => {
      await waitForExit(server, { signal: "SIGTERM" });
      await fixture.close();
    },
  };
}

const wait = { timeout: 30_000 };

it("answers a message once when the client sends it again after a server crash", async () => {
  const s = await crashable();
  try {
    const running = [await s.direct("direct_running"), await s.room("room_running")];
    const saved = [await s.direct("direct_saved"), await s.room("room_saved")];
    const all = [...running, ...saved];
    for (const chat of all) await s.send(chat);
    await expect.poll(() => all.map(s.turns), wait).toEqual([1, 1, 1, 1]);

    await s.crash();
    s.undoTurns(saved);
    s.finish(true);
    await s.start();
    // The server takes up the turns that ran by itself. It knows nothing about the other two.
    await expect.poll(async () => [...running.map(s.turns), await s.settled()], wait).toEqual([1, 1, true]);
    expect(saved.map(s.turns)).toEqual([0, 0]);

    for (const chat of all) expect((await s.send(chat, 409, "Other words")).error).toContain("another message");
    // Two copies at once, as a client with a dead connection sends them.
    for (const chat of all) {
      const [first, second] = await Promise.all([s.send(chat), s.send(chat)]);
      expect(second.message.id).toBe(first.message.id);
      expect(first.message).toMatchObject({ text: chat.text, sendId: chat.sendId });
      expect(first.message).not.toHaveProperty("turnOwed");
    }
    await expect.poll(async () => [...saved.map(s.turns), await s.settled()], wait).toEqual([1, 1, true]);
    for (const chat of all) {
      expect((await s.messages(chat)).at(-1).role).toBe("bot");
      await s.send(chat);
      await s.send(chat, 409, "Other words");
    }
    await expect.poll(s.settled, wait).toBe(true);
    expect(all.map(s.turns)).toEqual([1, 1, 1, 1]);
    for (const chat of all) expect(await s.lines(chat)).toHaveLength(1);
  } finally { await s.close(); }
}, 120_000);

it.each(["SIGKILL", "SIGTERM"] as const)("starts a room message that waited for a busy member at %s, but not one that was stopped or overtaken, or that another caller repeats", async (signal) => {
  const s = await crashable();
  try {
    const kai = await s.bot("Kai");
    const busy = s.chat(`/api/bots/${kai.id}`, kai.threadId, "busy_elsewhere");
    await s.send(busy);
    await expect.poll(() => s.turns(busy), wait).toBe(1);
    const waiting = await s.room("room_waiting", kai.id), stopped = await s.room("room_stopped", kai.id);
    const overtaken = await s.room("room_overtaken", kai.id, "Kai");
    const rooms = [waiting, stopped, overtaken];
    for (const room of rooms) {
      await s.send(room);
      await expect.poll(async () => (await s.messages(room)).length, wait).toBeGreaterThan(1);
      // While it waits, a resend only repeats the receipt.
      await s.send(room);
    }
    await s.api("POST", `${stopped.path}/interrupt`, { threadId: stopped.threadId }, 200);
    await expect.poll(async () => (await s.lines(stopped))[0].turnOwed, wait).toBeUndefined();

    await s.crash(signal);
    s.finish(true);
    await s.start();
    await expect.poll(async () => [s.turns(busy), await s.settled()], wait).toEqual([1, true]);

    // The line came from a program on this computer. A browser that repeats it gets the receipt and starts nothing.
    const repeated = await s.send(waiting, 202, waiting.text, s.browser);
    expect(repeated.message.via).toBe("api");
    await s.send(stopped);
    // A newer line that asks nobody: a turn on the older line would take this one as its request.
    await s.api("POST", `${overtaken.path}/messages`, { text: "A note for the team", threadId: overtaken.threadId }, 202, s.browser);
    await s.send(overtaken);
    expect(await s.settled()).toBe(true);
    expect(rooms.map(s.turns)).toEqual([0, 0, 0]);

    await s.send(waiting);
    await expect.poll(async () => [s.turns(waiting), await s.settled()], wait).toEqual([1, true]);
    await s.send(waiting);
    expect(rooms.map(s.turns)).toEqual([1, 0, 0]);
    for (const room of rooms) expect(await s.lines(room)).toHaveLength(1);
  } finally { await s.close(); }
}, 120_000);

it("keeps one line when the resent message waits for a free slot and the server crashes again", async () => {
  const s = await crashable();
  try {
    await s.api("PATCH", "/api/config", { threads: { maxConcurrentPerBot: 1 } }, 200);
    const lin = await s.bot("Lin");
    const { task } = await s.api("POST", `/api/bots/${lin.id}/tasks`, { title: "Side" }, 201);
    const side = s.chat(`/api/bots/${lin.id}`, task.threadId, "side_saved");
    const main = s.chat(`/api/bots/${lin.id}`, lin.threadId, "main_holds_the_slot");
    await s.send(side);
    await expect.poll(() => s.turns(side), wait).toBe(1);
    await s.crash();
    s.undoTurns([side]);
    await s.start();

    await s.send(main);
    await expect.poll(() => s.turns(main), wait).toBe(1);
    const queued = await s.send(side);
    expect(queued).toMatchObject({ queued: true, reason: "capacity" });
    expect((await s.send(side)).queueId).toBe(queued.queueId);
    // The prompt of the other thread can quote this one, so count from here.
    const quoted = s.turns(side);
    s.open(main.threadId);
    await expect.poll(() => s.turns(side), wait).toBe(quoted + 1);
    expect(await s.lines(side)).toHaveLength(1);

    await s.crash();
    s.finish(true);
    await s.start();
    await s.send(side);
    await expect.poll(s.settled, wait).toBe(true);
    expect(await s.lines(side)).toHaveLength(1);
  } finally { await s.close(); }
}, 120_000);
