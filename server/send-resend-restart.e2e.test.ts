import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it } from "vitest";

import { launchVerificationServer, verificationServerEnvironment } from "../scripts/control-seira.ts";
import { waitForExit } from "./testing/cleanup.ts";

const root = fileURLToPath(new URL("..", import.meta.url));

/** One conversation of the test: where to send, and the line sent there. */
interface Chat { path: string; threadId: string; text: string; sendId: string }

it("answers a message once when the client sends it again after a server crash", async () => {
  const fixture = await launchVerificationServer();
  const { url, dataDir, logPath } = fixture.info;
  const promptLog = join(dataDir, "prompts.jsonl");
  let restarted: ChildProcess | undefined;

  const api = async (method: string, path: string, body: unknown, status: number) => {
    const response = await fetch(`${url}${path}`, {
      method, headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
    });
    const result = await response.json() as any;
    expect(response.status, JSON.stringify(result)).toBe(status);
    return result;
  };
  const send = (chat: Chat, status = 202, text = chat.text) =>
    api("POST", `${chat.path}/messages`, { text, threadId: chat.threadId, sendId: chat.sendId }, status);
  const messages = async (chat: Chat) =>
    (await (await fetch(`${url}/api/threads/${chat.threadId}/messages?limit=100`)).json() as any).messages as any[];
  const lines = async (chat: Chat) => (await messages(chat)).filter((message) => message.sendId === chat.sendId);
  const replies = async (chat: Chat) => {
    const all = await messages(chat);
    const asked = all.findIndex((message) => message.sendId === chat.sendId);
    return all.slice(asked + 1).filter((message) => message.role === "bot" && message.kind === "text");
  };
  /** Turns whose prompt holds the chat's own words. */
  const turns = (chat: Chat) => {
    try { return readFileSync(promptLog, "utf8").split("\n").filter((line) => line.includes(chat.text)).length; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0; throw error; }
  };
  const settled = async () => {
    const { bots } = await (await fetch(`${url}/api/bots`)).json() as { bots: Array<{ busy?: boolean }> };
    return bots.every((bot) => !bot.busy);
  };

  try {
    const wrapper = join(dataDir, "resend-claude.mjs");
    writeFileSync(wrapper, [
      "#!/usr/bin/env node",
      'import { existsSync } from "node:fs";',
      `process.env.FAKE_CLAUDE_MODE = existsSync(${JSON.stringify(join(dataDir, "restarted"))}) ? "happy" : "slow";`,
      `process.env.FAKE_CLAUDE_SLOW_FINISH_GATE = ${JSON.stringify(join(dataDir, "never"))};`,
      `process.env.FAKE_CLAUDE_PROMPTS = ${JSON.stringify(promptLog)};`,
      'process.stdin.on("end", () => process.exit(0));',
      `await import(${JSON.stringify(pathToFileURL(join(root, "server/testing/fake-claude-cli.ts")).href)});`,
    ].join("\n"), { mode: 0o700 });
    await api("PATCH", "/api/instances/claude", { cli: wrapper }, 200);

    const bot = async (name: string) => (await api("POST", "/api/bots", { name }, 201)).bot;
    const direct = async (name: string, key: string): Promise<Chat> => {
      const made = await bot(name);
      return { path: `/api/bots/${made.id}`, threadId: made.threadId, text: `Question ${key}`, sendId: `resend_restart_${key}` };
    };
    const room = async (name: string, key: string): Promise<Chat> => {
      const member = await bot(`${name} member`);
      const { group } = await api("POST", "/api/groups", {
        name, memberIds: [member.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: member.id } },
      }, 201);
      return { path: `/api/groups/${group.id}`, threadId: group.threadId, text: `Question ${key}`, sendId: `resend_restart_${key}` };
    };
    const running = [await direct("Running", "direct_running"), await room("Running room", "room_running")];
    const saved = [await direct("Saved", "direct_saved"), await room("Saved room", "room_saved")];
    const all = [...running, ...saved];
    for (const chat of all) await send(chat);
    await expect.poll(() => all.map(turns), { timeout: 20_000 }).toEqual([1, 1, 1, 1]);

    await waitForExit(fixture.child, { signal: "SIGKILL" });
    // No signal lands between the save of a message and the start of its turn, so take away what the turn left: the
    // disk is then as a stop at that point leaves it.
    const chats = new DatabaseSync(join(dataDir, "messages.db"));
    const work = new DatabaseSync(join(dataDir, "runtime.db"));
    try {
      for (const chat of saved) {
        const line = chats.prepare("SELECT rowid AS row, id FROM messages WHERE thread_id = ? AND json_extract(json, '$.sendId') = ?")
          .get(chat.threadId, chat.sendId) as { row: number; id: string };
        chats.prepare("DELETE FROM messages WHERE thread_id = ? AND rowid > ?").run(chat.threadId, line.row);
        chats.prepare("UPDATE messages SET json = json_remove(json, '$.requestPending', '$.reactions') WHERE thread_id = ? AND id = ?").run(chat.threadId, line.id);
        chats.prepare("UPDATE thread_state SET active_leaf_id = ? WHERE thread_id = ?").run(line.id, chat.threadId);
        expect(work.prepare("DELETE FROM assignments WHERE assignee_thread_id = ?").run(chat.threadId).changes).toBe(1);
      }
    } finally { chats.close(); work.close(); }
    writeFileSync(promptLog, "");
    writeFileSync(join(dataDir, "restarted"), "turns finish now");

    const log = openSync(logPath, "a", 0o600);
    restarted = spawn(process.execPath, ["--experimental-strip-types", join(root, "server/index.ts")], {
      cwd: root, env: verificationServerEnvironment(process.env, dataDir, Number(new URL(url).port)), stdio: ["ignore", log, log],
    });
    closeSync(log);
    await expect.poll(async () => {
      expect(restarted?.exitCode, `see ${logPath}`).toBeNull();
      try { return (await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1_000) })).ok; } catch { return false; }
    }, { timeout: 30_000 }).toBe(true);
    // The server takes up the turns that ran by itself. It knows nothing about the other two.
    await expect.poll(async () => [...running.map(turns), await settled()], { timeout: 30_000 }).toEqual([1, 1, true]);
    expect(saved.map(turns)).toEqual([0, 0]);

    // Different words under the same id are refused before and after the turn starts.
    for (const chat of all) expect((await send(chat, 409, "Other words")).error).toContain("another message");
    // Two copies at once, as a client with a dead connection sends them.
    for (const chat of all) {
      const [first, second] = await Promise.all([send(chat), send(chat)]);
      expect(second.message.id).toBe(first.message.id);
      expect(first.message).toMatchObject({ text: chat.text, sendId: chat.sendId });
    }
    await expect.poll(async () => [...await Promise.all(saved.map(async (chat) => (await replies(chat)).length)), await settled()],
      { timeout: 30_000 }).toEqual([1, 1, true]);
    for (const chat of all) {
      await send(chat);
      await send(chat, 409, "Other words");
    }
    await expect.poll(settled, { timeout: 15_000 }).toBe(true);
    expect(all.map(turns)).toEqual([1, 1, 1, 1]);
    for (const chat of all) expect(await lines(chat)).toHaveLength(1);
  } finally {
    await waitForExit(restarted, { signal: "SIGTERM" });
    await fixture.close();
  }
}, 120_000);
