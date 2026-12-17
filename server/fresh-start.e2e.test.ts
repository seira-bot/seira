import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

import { launchVerificationServer, runControlSeira } from "../scripts/control-seira.ts";
import { request } from "../scripts/mcp-server.ts";
import type { WireMessage } from "../shared/wire.ts";
import { withoutTurnClock } from "./testing/turn-clock-text.ts";

const OLD = /OLD_SECRET_ALPHA|OLD_BETA_REPLY|OLD_DELTA_REPLY|OLD_GAMMA_MORE|Earlier conversation summary/;

async function setup(extraEnv: NodeJS.ProcessEnv) {
  const fixture = await launchVerificationServer({ ...process.env, ...extraEnv }, undefined, undefined, undefined, undefined, undefined, ["codex"]);
  const control = async (...args: string[]) => runControlSeira([...args, "--url", fixture.info.url]) as Promise<any>;
  const bot = (await control("new-bot", "--name", "Fresh probe")).bot;
  const thread: string = bot.activeTaskId;
  const api = (path: string, options: RequestInit = {}) => request(path, options, fixture.info.url);
  const messages = async () => (await api(`/api/threads/${thread}/messages?limit=200`) as { messages: WireMessage[] }).messages;
  const settled = async () => expect((await control("wait", "--bot", bot.id, "--task", thread, "--timeout", "30")).status).toBe("settled");
  const dump = () => JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8"));
  /** Set by a test while its turn must carry nothing from before the divider. */
  let oldLines = /(?!)/;
  const send = async (text: string) => {
    await control("send", "--bot", bot.id, "--task", thread, "--text", text);
    await settled();
    const sent = dump();
    const full = withoutTurnClock(String(sent.prompt.message.content));
    // Everything the provider got is checked (`full`); `prompt` is the line itself, under the reminder a new process opens with.
    expect(full).not.toMatch(oldLines);
    return { prompt: full.replace(/^<system-reminder>[\s\S]*?<\/system-reminder>\s*/, ""), full, pid: sent.pid as number, argv: sent.argv as string[] };
  };
  const startFresh = () => api(`/api/bots/${bot.id}/start-fresh`, { method: "POST", body: JSON.stringify({ threadId: thread }) });
  const close = async () => { try { await fixture.close(); } finally { expect(existsSync(fixture.info.dataDir)).toBe(false); } };
  const guard = () => { oldLines = OLD; };
  return { fixture, control, bot, thread, api, messages, settled, send, startFresh, guard, close };
}

it("sends the provider nothing from before the divider, while a warm session and the turn before it stay untouched", async () => {
  // The reply state keeps the scripted replies in order across the new process, so "OLD" only ever marks the turns before the divider.
  const dir = mkdtempSync(join(tmpdir(), "seira-fresh-start-"));
  const f = await setup({ FAKE_CLAUDE_REPLIES: JSON.stringify(["OLD_BETA_REPLY", "OLD_DELTA_REPLY", "after one", "after two", "after three"]), FAKE_CLAUDE_REPLY_STATE: join(dir, "replies") });
  try {
    const first = await f.send("OLD_SECRET_ALPHA remember this");
    expect(first.prompt).toBe("OLD_SECRET_ALPHA remember this");
    expect(first.argv).not.toContain("--resume");

    // Before the divider nothing changes: the warm process takes the turn, sent only the new line.
    const second = await f.send("OLD_GAMMA_MORE and this");
    expect(second.prompt).toBe("OLD_GAMMA_MORE and this");
    expect(second.pid).toBe(first.pid);

    // A summary written before the divider must not cross it either.
    await f.api(`/api/bots/${f.bot.id}/compact`, { method: "POST", body: JSON.stringify({ threadId: f.thread }) });
    await f.settled();
    expect((await f.messages()).some((m) => m.kind === "compaction" && m.compaction && !m.compaction.fresh)).toBe(true);

    f.guard();
    const reset = await f.startFresh() as { message: WireMessage | null };
    expect(reset.message?.compaction?.fresh).toBe(true);
    const shown = await f.messages();
    expect(shown.at(-1)?.compaction?.fresh).toBe(true);
    expect(shown.some((m) => m.text?.includes("OLD_SECRET_ALPHA"))).toBe(true);

    // The next turn is a new provider session, carrying only its own words.
    const third = await f.send("after the divider");
    expect(third.prompt).toBe("after the divider");
    expect(third.argv).not.toContain("--resume");
    expect(third.pid).not.toBe(first.pid);

    // After it, the new session continues normally.
    const fourth = await f.send("still fresh");
    expect(fourth.prompt).toBe("still fresh");
    expect(fourth.pid).toBe(third.pid);

    // A switched-in engine replays only what follows the divider.
    const codex = (await f.control("models")).instances.find((item: any) => item.instanceId === "codex");
    await f.api(`/api/bots/${f.bot.id}/tasks/${f.thread}`, { method: "PATCH", body: JSON.stringify({ modelSelection: { instanceId: "codex", model: codex.models.options[0].id }, requireAvailableModel: true }) });
    await f.control("send", "--bot", f.bot.id, "--task", f.thread, "--text", "now on another engine");
    await f.settled();
    const sent = readFileSync(join(f.fixture.info.dataDir, "native", `${f.thread}.ndjson`), "utf8").trim().split("\n").map((line) => JSON.parse(line)).findLast((entry) => entry.dir === "out" && entry.msg?.method === "turn/start");
    const joined = withoutTurnClock((sent.msg.params.input as Array<{ text?: string }>).map((part) => part.text ?? "").join("\n"));
    expect(joined).toContain("User: after the divider");
    expect(joined).toContain("User: still fresh");
    expect(joined).not.toMatch(OLD);
    expect(joined.endsWith("now on another engine")).toBe(true);

    // A summary written after the divider covers only what follows it.
    await f.api(`/api/bots/${f.bot.id}/compact`, { method: "POST", body: JSON.stringify({ threadId: f.thread }) });
    await f.settled();
    const newest = (await f.messages()).findLast((m) => m.kind === "compaction" && !m.compaction?.fresh)!;
    expect(newest.compaction?.summary).toMatch(/after the divider|after one/);
    expect(newest.compaction?.summary).not.toMatch(OLD);
  } finally { await f.close(); rmSync(dir, { recursive: true, force: true }); }
}, 120_000);

it("does not resume the old session when the engine process has already exited", async () => {
  const f = await setup({ FAKE_CLAUDE_EXIT_AFTER_TURN: "1" });
  try {
    const first = await f.send("OLD_SECRET_ALPHA remember this");
    const second = await f.send("OLD_GAMMA_MORE and this");
    // Before the divider a cold turn resumes, as it always has.
    expect(second.argv).toContain("--resume");
    expect(second.prompt).toBe("OLD_GAMMA_MORE and this");
    expect(second.pid).not.toBe(first.pid);

    f.guard();
    await f.startFresh();
    const third = await f.send("after the divider");
    expect(third.prompt).toBe("after the divider");
    expect(third.argv).not.toContain("--resume");
  } finally { await f.close(); }
}, 120_000);

it("keeps the session and messages when another phone changes the branch before confirmation", async () => {
  const f = await setup({});
  try {
    const post = async (path: string, body: unknown, headers: Record<string, string> = {}) => {
      const response = await fetch(f.fixture.info.url + path, {
        method: "POST", headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
      });
      return { status: response.status, body: await response.json() as Record<string, unknown> };
    };
    const remote = { "x-forwarded-for": "198.51.100.21", "x-forwarded-proto": "https" };
    const pairPhone = async (label: string) => {
      const opened = await post("/api/auth/pairing", { scopes: ["client"], device: "phone" });
      const paired = await post("/api/auth/pair", { code: opened.body.code, label }, remote);
      expect(paired.status).toBe(200);
      expect(paired.body.token).toEqual(expect.any(String));
      return { ...remote, authorization: `Bearer ${paired.body.token}` };
    };
    const phone = await pairPhone("First phone");
    const other = await pairPhone("Second phone");
    expect(phone.authorization === other.authorization).toBe(false);
    const path = `/api/bots/${f.bot.id}`;
    const context = () => post(path + "/context", { threadId: f.thread }, phone);
    const confirm = (leafId: unknown) => post(path + "/start-fresh", { threadId: f.thread, leafId }, phone);

    await f.send("first");
    const original = await f.messages();
    const firstLeaf = original.at(-1)?.id;
    const message = original.find((m) => m.role === "user" && m.kind === "text");
    expect(message).toBeDefined();
    const edit = await post(path + `/messages/${message!.id}/edit`, { threadId: f.thread, text: "alternative" }, other);
    expect(edit.status).toBe(202);
    await f.settled();
    const shown = await context();
    expect(shown.status).toBe(200);
    expect(shown.body.leafId).toEqual(expect.any(String));
    expect(shown.body.leafId).not.toBe(firstLeaf);
    const switched = await post(path + "/active-branch", { threadId: f.thread, messageId: firstLeaf }, other);
    expect(switched).toMatchObject({ status: 200, body: { activeLeafId: firstLeaf } });
    const next = await f.send("continue on the original branch");
    const active = await context();
    expect(active.body.leafId).toEqual(expect.any(String));
    const before = await f.messages();
    const stale = { status: 409, body: { errorKey: "serverError.chat.staleFresh" } };
    expect(await confirm(shown.body.leafId)).toMatchObject(stale);
    expect(await confirm(null)).toMatchObject(stale);
    expect(await f.messages()).toEqual(before);
    expect((await context()).body.leafId).toBe(active.body.leafId);
    expect((await f.send("same session")).pid).toBe(next.pid);

    const current = await context();
    expect(current.body.leafId).toEqual(expect.any(String));
    expect((await confirm(current.body.leafId)).status).toBe(200);
    expect((await f.messages()).filter((m) => m.compaction?.fresh)).toHaveLength(1);
  } finally { await f.close(); }
}, 90_000);

it("refuses while a turn is running, and a repeat press adds nothing", async () => {
  const f = await setup({ FAKE_CLAUDE_MODE: "hang" });
  try {
    await f.control("send", "--bot", f.bot.id, "--task", f.thread, "--text", "stuck turn");
    await expect.poll(async () => (await f.api(`/api/bots`) as { bots: Array<{ id: string; busy: boolean }> }).bots.find((b) => b.id === f.bot.id)?.busy, { timeout: 20_000 }).toBe(true);
    await expect(f.startFresh()).rejects.toThrow(/409|stop it before starting fresh/);
    await f.api(`/api/bots/${f.bot.id}/interrupt`, { method: "POST", body: JSON.stringify({ threadId: f.thread }) });
    await expect.poll(async () => (await f.api(`/api/bots`) as { bots: Array<{ id: string; busy: boolean }> }).bots.find((b) => b.id === f.bot.id)?.busy, { timeout: 20_000 }).toBe(false);

    await f.startFresh();
    expect(((await f.startFresh()) as { message: unknown }).message).toBeNull();
    expect((await f.messages()).filter((m) => m.compaction?.fresh)).toHaveLength(1);
  } finally { await f.close(); }
}, 90_000);
