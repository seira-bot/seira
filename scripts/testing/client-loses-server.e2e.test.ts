// A client loses its server and finds it again: the app's own live stream and send logic, with their default timings,
// against a real server that is killed or cut off by a loopback relay. A disposable home and a synthetic engine.
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { get } from "node:http";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { waitForExit } from "../../server/testing/cleanup.ts";
import { hostTimeout } from "../../server/testing/host-timeout.ts";
import { openLiveEvents, type LiveEventSourceLike } from "../../src/lib/live-events.ts";
import { api } from "../../src/state/api.ts";
import { sendReconciled } from "../../src/state/optimistic-send.ts";
import { launchVerificationServer, verificationServerEnvironment } from "../control-seira.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));
const realFetch = globalThis.fetch;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const seconds = (from: number, to: number | null) => (to === null ? null : Math.round((to - from) / 100) / 10);

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** When `done` first held, or null when it did not within `ms`: a case reports its numbers either way. */
async function until(done: () => boolean | Promise<boolean>, ms: number): Promise<number | null> {
  for (const deadline = Date.now() + ms; Date.now() < deadline; await sleep(100)) {
    if (await done()) return Date.now();
  }
  return null;
}

type Message = { id: string; role: string; kind: string; text?: string; sendId?: string };

async function server() {
  const fixture = await launchVerificationServer();
  const { url, dataDir, logPath } = fixture.info;
  const port = Number(new URL(url).port);
  let child: ChildProcess | undefined = fixture.child;
  cleanups.push(async () => {
    await waitForExit(child, { signal: "SIGTERM" });
    await fixture.close();
  });
  const post = async (path: string, body: unknown, status: number) => {
    const response = await realFetch(`${url}${path}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
    });
    const result = await response.json() as any;
    expect(response.status, JSON.stringify(result)).toBe(status);
    return result;
  };
  const bot = (await post("/api/bots", { name: "Wren" }, 201)).bot as { id: string; threadId: string };
  const history = async () => ((await (await realFetch(`${url}/api/threads/${bot.threadId}/messages?limit=100`)).json()) as { messages: Message[] })
    .messages.filter((message) => message.kind === "text");
  return {
    port, bot, history,
    say: (text: string, sendId: string) => post(`/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId, sendId }, 202),
    answered: async (count: number) => {
      const at = await until(async () => (await history()).filter((message) => message.role === "bot").length >= count, 30_000);
      expect.soft(at, `the bot did not send answer ${count}`).not.toBeNull();
    },
    kill: () => waitForExit(child, { signal: "SIGKILL" }),
    start: async () => {
      const log = openSync(logPath, "a", 0o600);
      child = spawn(process.execPath, ["--experimental-strip-types", join(root, "server/index.ts")], {
        cwd: root, env: verificationServerEnvironment(process.env, dataDir, port), stdio: ["ignore", log, log],
      });
      closeSync(log);
      const healthy = await until(async () => {
        try { return (await realFetch(`${url}/api/health`, { signal: AbortSignal.timeout(1_000) })).ok; } catch { return false; }
      }, 30_000);
      expect(healthy, `the server did not come back, see ${logPath}`).not.toBeNull();
      return healthy!;
    },
  };
}

/** The network between the client and the server. `refuse` breaks every connection and turns new ones away;
 * `goSilent` does the same to new ones but leaves the open ones standing with nothing passing, ever again. */
async function relay(upstream: number) {
  const links = new Set<{ silent: boolean; end: () => void }>();
  let open = true;
  let onPost: (() => void) | null = null;
  let posts = 0;
  const listener = createServer((client: Socket) => {
    if (!open) return void client.destroy();
    const behind = connect(upstream, "127.0.0.1");
    let dropAnswer: (() => void) | null = null;
    const link = { silent: false, end: () => { links.delete(link); client.destroy(); behind.destroy(); } };
    links.add(link);
    client.on("data", (chunk) => {
      if (link.silent) return;
      if (chunk.includes("POST /api/")) {
        posts += 1;
        dropAnswer = onPost;
        onPost = null;
      }
      behind.write(chunk);
    });
    behind.on("data", (chunk) => {
      if (link.silent) return;
      if (!dropAnswer) return void client.write(chunk);
      link.end();
      dropAnswer();
    });
    client.on("error", link.end);
    client.on("close", link.end);
    behind.on("error", () => { if (!link.silent) link.end(); });
    behind.on("close", () => { if (!link.silent) link.end(); });
  });
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => {
    for (const link of links) link.end();
    await new Promise((resolve) => listener.close(resolve));
  });
  return {
    url: `http://127.0.0.1:${(listener.address() as AddressInfo).port}`,
    posts: () => posts,
    refuse: () => {
      open = false;
      for (const link of links) link.end();
    },
    goSilent: () => {
      open = false;
      for (const link of links) link.silent = true;
    },
    restore: () => { open = true; },
    /** The next POST reaches the server; its answer never reaches the client. */
    loseNextAnswer: (then: () => void = () => {}) => { onPost = then; },
  };
}

/** A request on a connection of its own, so no answer is read from one that an earlier fault left behind. */
function request(url: string, onData: (chunk: string) => void, done: (ok: boolean) => void) {
  let ended = false;
  const onEnd = (ok: boolean) => {
    if (ended) return;
    ended = true;
    done(ok);
  };
  const sent = get(url, { agent: false }, (response) => {
    if (response.statusCode !== 200) return onEnd(false);
    response.setEncoding("utf8");
    response.on("data", onData);
    response.on("end", () => onEnd(true));
    response.on("error", () => onEnd(false));
  });
  sent.on("error", () => onEnd(false));
  return () => sent.destroy();
}

const readJson = (url: string) => new Promise<any>((resolve, reject) => {
  let body = "";
  request(url, (chunk) => { body += chunk; }, (ok) => (ok ? resolve(JSON.parse(body)) : reject(new Error("no answer"))));
});

/** The app's live stream through `base`. What it shows is the last reloaded conversation plus the message frames since. */
function client(base: string, threadId: string) {
  const attempts: number[] = [];
  const hellos: Array<{ at: number; resumed: boolean }> = [];
  const frames = new Map<string, number>();
  const view = new Set<string>();
  let reloadedAt = 0;
  const createEventSource = (path: string): LiveEventSourceLike => {
    let closed = false;
    let buffered = "";
    let lastEventId = "";
    attempts.push(Date.now());
    const source: LiveEventSourceLike = { onopen: null, onerror: null, onmessage: null, close: () => { closed = true; abort(); } };
    const abort = request(`${base}${path}`, (chunk) => {
      buffered += chunk;
      for (let end = buffered.indexOf("\n\n"); end !== -1; end = buffered.indexOf("\n\n")) {
        const lines = buffered.slice(0, end).split("\n");
        buffered = buffered.slice(end + 2);
        for (const line of lines) if (line.startsWith("id: ")) lastEventId = line.slice(4);
        const data = lines.filter((line) => line.startsWith("data: ")).map((line) => line.slice(6)).join("\n");
        if (!data || closed) continue;
        const frame = JSON.parse(data);
        if (frame.kind === "hello") hellos.push({ at: Date.now(), resumed: frame.resumed });
        source.onmessage?.({ data, lastEventId });
      }
    }, () => { if (!closed) source.onerror?.(); });
    return source;
  };
  cleanups.push(openLiveEvents({
    onFrame: (frame) => {
      const { message, threadId: from } = frame as { message?: Message; threadId?: string };
      if (frame.kind !== "message" || from !== threadId || !message || message.kind !== "text") return;
      frames.set(message.id, (frames.get(message.id) ?? 0) + 1);
      view.add(message.id);
    },
    onSnapshotRequired: async () => {
      view.clear();
      try {
        const loaded = await readJson(`${base}/api/threads/${threadId}/messages?limit=100`) as { messages: Message[] };
        for (const message of loaded.messages) view.add(message.id);
        reloadedAt = Date.now();
        return true;
      } catch {
        return false;
      }
    },
  }, { createEventSource, isVisible: () => true, isOnline: () => true, now: Date.now }));
  return {
    attempts, hellos, view,
    reloadedAt: () => reloadedAt,
    repeatedFrames: () => [...frames].filter(([, count]) => count > 1).length,
  };
}

const report = (name: string, numbers: Record<string, unknown>) => console.log(`[lost-server] ${name} ${JSON.stringify(numbers)}`);

it("B1: the server is killed and comes back", async () => {
  const s = await server();
  const net = await relay(s.port);
  const app = client(net.url, s.bot.threadId);
  expect(await until(() => app.reloadedAt() > 0, 15_000)).not.toBeNull();
  await s.say("before the server stops", "lost_server_b1_before");
  await s.answered(1);

  const hellos = app.hellos.length;
  await s.kill();
  await sleep(15_000);
  const healthy = await s.start();
  const sentBeforeClientReturned = app.hellos.length === hellos;
  await s.say("while the client is still away", "lost_server_b1_away");
  await s.answered(2);
  await until(() => app.hellos.length > hellos && app.reloadedAt() >= app.hellos[hellos]!.at, 60_000);
  const back = app.hellos[hellos]?.at ?? null;
  await s.say("after the client is back", "lost_server_b1_after");
  await s.answered(3);
  const all = async () => (await s.history()).map((message) => message.id);
  await until(async () => (await all()).every((id) => app.view.has(id)), 30_000);

  const history = await s.history();
  const numbers = {
    secondsToRecover: seconds(healthy, back),
    sentBeforeClientReturned,
    resumed: app.hellos.at(-1)?.resumed,
    connectAttempts: app.attempts.length,
    messagesOnServer: history.length,
    missing: history.filter((message) => !app.view.has(message.id)).length,
    userMessages: history.filter((message) => message.role === "user").length,
    repeatedFrames: app.repeatedFrames(),
    manualSteps: 0,
  };
  report("B1", numbers);
  expect.soft(back).not.toBeNull();
  expect.soft(numbers.secondsToRecover).toBeLessThanOrEqual(15);
  expect.soft(numbers).toMatchObject({ resumed: false, userMessages: 3, missing: 0, repeatedFrames: 0 });
}, hostTimeout(180_000));

it("B2: the network goes silent while the server stays up", async () => {
  const s = await server();
  const net = await relay(s.port);
  const app = client(net.url, s.bot.threadId);
  expect(await until(() => app.reloadedAt() > 0, 15_000)).not.toBeNull();
  await s.say("before the network drops", "lost_server_b2_before");
  await s.answered(1);
  expect(await until(async () => (await s.history()).every((message) => app.view.has(message.id)), 15_000)).not.toBeNull();

  const attempts = app.attempts.length;
  const hellos = app.hellos.length;
  const cut = Date.now();
  net.goSilent();
  await s.say("first one sent from elsewhere", "lost_server_b2_first");
  await s.answered(2);
  await s.say("second one sent from elsewhere", "lost_server_b2_second");
  await s.answered(3);
  await until(() => app.attempts.length > attempts, 90_000);
  const noticed = app.attempts[attempts] ?? null;
  const restored = Date.now();
  net.restore();
  await until(() => app.hellos.length > hellos, 60_000);
  const back = app.hellos[hellos]?.at ?? null;
  await until(async () => (await s.history()).every((message) => app.view.has(message.id)), 30_000);

  const history = await s.history();
  const numbers = {
    secondsToNotice: seconds(cut, noticed),
    secondsToRecover: seconds(restored, back),
    resumed: app.hellos.at(-1)?.resumed,
    connectAttempts: app.attempts.length,
    messagesOnServer: history.length,
    missing: history.filter((message) => !app.view.has(message.id)).length,
    userMessages: history.filter((message) => message.role === "user").length,
    repeatedFrames: app.repeatedFrames(),
    manualSteps: 0,
  };
  report("B2", numbers);
  expect.soft(noticed).not.toBeNull();
  expect.soft(numbers.secondsToNotice).toBeLessThanOrEqual(75);
  expect.soft(back).not.toBeNull();
  expect.soft(numbers.secondsToRecover).toBeLessThanOrEqual(15);
  expect.soft(numbers).toMatchObject({ resumed: true, userMessages: 3, missing: 0, repeatedFrames: 0 });
}, hostTimeout(240_000));

it.each([
  { name: "B3a: the answer to a send is lost once", arrives: true, outage: 0, gaveUp: false, before: 1 },
  { name: "B3b: the answer is lost and the network stays down", arrives: true, outage: 10_000, gaveUp: true, before: 1 },
  { name: "B3c: the send never arrives while the network is down", arrives: false, outage: 10_000, gaveUp: true, before: 0 },
])("$name", async ({ name, arrives, outage, gaveUp, before }) => {
  const s = await server();
  const net = await relay(s.port);
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
    realFetch(typeof input === "string" && input.startsWith("/") ? `${net.url}${input}` : input, init));
  const sendId = `lost_server_${name.slice(0, 3).toLowerCase()}_send`;
  let attempts = 0;
  const post = () => {
    attempts += 1;
    return api(`/api/bots/${s.bot.id}/messages`, { method: "POST", body: JSON.stringify({ text: "one question", threadId: s.bot.threadId, sendId }) });
  };
  const copies = async () => (await s.history()).filter((message) => message.sendId === sendId).length;
  let back: Promise<void> = Promise.resolve();
  const drop = () => {
    net.refuse();
    back = sleep(outage).then(net.restore);
  };
  if (!arrives) drop();
  else net.loseNextAnswer(outage ? drop : undefined);

  const started = Date.now();
  const failed = await sendReconciled(post, () => false).then(() => false, () => true);
  const ended = Date.now();
  const attemptsAlone = attempts;
  await back;
  const copiesBefore = await copies();
  if (failed) await sendReconciled(post, () => false);
  await s.answered(1);
  const numbers = {
    attemptsAlone, gaveUp: failed, secondsInSend: seconds(started, ended), postsThatReachedTheRelay: net.posts(),
    copiesBefore, copiesAfter: await copies(), manualSteps: failed ? 1 : 0,
  };
  report(name.slice(0, 3), numbers);
  expect.soft(numbers).toMatchObject({ gaveUp, copiesBefore: before, copiesAfter: 1 });
}, hostTimeout(90_000));
