// A move from one server to another that is interrupted and then taken up again: the connection breaks, the new server
// dies, or the old server dies. Two disposable fake-engine servers on this machine, with data made here. Counts and
// hashes before and after show that nothing is lost and nothing is written twice.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join, relative } from "node:path";
import { describe, expect, it } from "vitest";

import {
  launchVerificationServer, runControlSeira, verificationServerArgs, verificationServerEnvironment,
} from "../scripts/control-seira.ts";
import { escapeAttribute } from "../src/lib/composer-attachments.ts";
import { waitForExit } from "./testing/cleanup.ts";

const PASSWORD = "fixture-backup-password-only";
const LARGE_FILE_BYTES = 6 * 1024 * 1024;
const TIMEOUT_MS = 180_000;

const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
const evidence = (scenario: string, step: string, value: unknown) => console.log(`MOVE ${scenario} | ${step} | ${JSON.stringify(value)}`);

/** A fake-engine server that can be ended and started again on the same data folder and port. */
async function startServer() {
  const fixture = await launchVerificationServer({ SEIRA_TEST_LINKED_LOOPBACK: "1" });
  const { dataDir, url, logPath } = fixture.info;
  // The launcher uses the data folder as HOME, which a backup refuses to carry. Run with a home inside an excluded folder.
  const home = join(dataDir, "providers", "fixture-home");
  const env: NodeJS.ProcessEnv = {
    ...verificationServerEnvironment({ SEIRA_TEST_LINKED_LOOPBACK: "1" }, dataDir, Number(new URL(url).port)),
    HOME: home, USERPROFILE: home, APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local"),
    XDG_CONFIG_HOME: join(home, ".config"), XDG_CACHE_HOME: join(home, ".cache"), XDG_DATA_HOME: join(home, ".local", "share"),
    HERMES_HOME: join(home, ".hermes"), FAKE_CLAUDE_DUMP: fixture.fixtureDumpPath,
  };
  let child: ChildProcess = fixture.child;

  const kill = (signal: "SIGTERM" | "SIGKILL") => waitForExit(child, { signal });
  const start = async () => {
    mkdirSync(home, { recursive: true });
    const log = openSync(logPath, "a", 0o600);
    child = spawn(process.execPath, verificationServerArgs(env), { env, stdio: ["ignore", log, log] });
    closeSync(log);
    const deadline = Date.now() + 30_000;
    for (;;) {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`The fixture server exited; see ${logPath}`);
      try {
        const response = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1_000) });
        const health = await response.json() as { pid?: number };
        if (response.ok && health.pid === child.pid) return;
      } catch { /* not listening yet */ }
      if (Date.now() >= deadline) throw new Error(`The fixture server did not start; see ${logPath}`);
      await pause(100);
    }
  };
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${url}${path}`, {
      method, headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(60_000),
    });
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  const ok = async (method: string, path: string, body?: unknown, status = 200) => {
    const answer = await api(method, path, body);
    expect(answer.status, `${method} ${path}: ${JSON.stringify(answer.body)}`).toBe(status);
    return answer.body;
  };
  const close = async () => {
    await kill("SIGTERM");
    await fixture.close();
  };

  try {
    await kill("SIGTERM");
    await start();
  } catch (error) {
    await close();
    throw error;
  }
  return { dataDir, url, kill, start, api, ok, close };
}

type Server = Awaited<ReturnType<typeof startServer>>;
type SeededFile = { label: string; path: string };

/** Three bots with marked messages, an attachment, a large file, a memory and a routine that is on. */
async function seed(server: Server) {
  const control = (...args: string[]) => runControlSeira([...args, "--url", server.url]);
  const botIds: string[] = [];
  const markers: string[] = [];
  for (const number of [1, 2, 3]) {
    const { bot } = await control("new-bot", "--name", `Move probe ${number}`) as { bot: { id: string } };
    botIds.push(bot.id);
    markers.push(`MOVE-MARK-${number}-${randomBytes(8).toString("hex")}`);
  }

  const attachment = Buffer.from(`Move attachment ${randomBytes(16).toString("hex")}\n`, "utf8");
  const uploaded = await fetch(`${server.url}/api/files?name=move-note.txt`, {
    method: "POST", headers: { "content-type": "text/plain" }, body: attachment,
  });
  expect(uploaded.status).toBe(201);
  const attached = await uploaded.json() as { path: string };

  for (const [index, botId] of botIds.entries()) {
    const file = index === 0 ? `\n<attached-file path="${escapeAttribute(attached.path)}" name="move-note.txt" />` : "";
    await control("send", "--bot", botId, "--text", `${markers[index]}${file}`);
    expect((await control("wait", "--bot", botId, "--timeout", "30") as { status: string }).status).toBe("settled");
  }

  const largeFile = join(server.dataDir, "workspaces", botIds[1]!, "large.bin");
  const memoryFile = join(server.dataDir, "workspaces", botIds[2]!, "MEMORY.md");
  mkdirSync(dirname(largeFile), { recursive: true });
  mkdirSync(dirname(memoryFile), { recursive: true });
  writeFileSync(largeFile, randomBytes(LARGE_FILE_BYTES));
  writeFileSync(memoryFile, `Move memory ${randomBytes(16).toString("hex")}\n`);

  // Twelve hours away, so it cannot run while the test does.
  const time = new Date(Date.now() + 12 * 3_600_000).toISOString().slice(11, 16);
  await server.ok("POST", "/api/routines", {
    botId: botIds[0], name: "Move probe routine", prompt: "Fixture routine", enabled: true,
    schedule: { type: "daily", time, weekdays: [], timeZone: "UTC" },
  }, 201);

  const files: SeededFile[] = [
    { label: "attachment", path: relative(server.dataDir, attached.path) },
    { label: "largeFile", path: relative(server.dataDir, largeFile) },
    { label: "memory", path: relative(server.dataDir, memoryFile) },
  ];
  return { markers, files };
}

/** What a server holds, in a form that can be compared between two data folders. */
async function inventory(server: Server, files: SeededFile[]) {
  const bots = (await server.ok("GET", "/api/bots?messages=200")).bots as Array<Record<string, any>>;
  const routines = (await server.ok("GET", "/api/routines")).routines as Array<Record<string, any>>;
  const messages = bots.flatMap((bot) => bot.messages as Array<{ id: string }>);
  const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);
  const content = JSON.stringify({
    bots: bots.map(({ id, name, soul, threadId, messages: own }) => ({ id: id as string, name, soul, threadId, messages: own })).sort(byId),
    routines: routines.map(({ id, botId, name, prompt }) => ({ id: id as string, botId, name, prompt })).sort(byId),
  }).split(JSON.stringify(server.dataDir).slice(1, -1)).join("<data>");
  return {
    bots: bots.length,
    messages: messages.length,
    uniqueMessageIds: new Set(messages.map((message) => message.id)).size,
    routines: routines.length,
    contentSha256: sha256(content),
    files: Object.fromEntries(files.map(({ label, path }) => {
      const file = join(server.dataDir, path);
      return [label, existsSync(file) ? sha256(readFileSync(file)) : "missing"];
    })),
  };
}

/** A new export on the old server and the sign-in that reads it: what a move code holds. */
async function moveCode(source: Server) {
  const exported = await source.ok("POST", "/api/workspace-backup/export", { password: PASSWORD });
  const grant = await source.ok("POST", "/api/workspace-backup/move-out", { id: exported.id });
  return { id: exported.id as string, token: grant.token as string, sha256: exported.sha256 as string, bytes: exported.bytes as number };
}

type MoveCode = Awaited<ReturnType<typeof moveCode>>;

async function startMove(target: Server, address: string, code: MoveCode): Promise<string> {
  const started = await target.ok("POST", "/api/workspace-backup/move-in", { address, id: code.id, token: code.token, sha256: code.sha256 }, 202);
  return started.id as string;
}

async function moveUntil(target: Server, id: string, done: (status: Record<string, any>) => boolean) {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const status = await target.ok("GET", `/api/workspace-backup/move-in/${id}`);
    if (done(status)) return status;
    if (status.state !== "pulling") throw new Error(`The move ended early: ${JSON.stringify(status)}`);
    if (Date.now() >= deadline) throw new Error(`The move did not get there: ${JSON.stringify(status)}`);
    await pause(100);
  }
}

const pulledFile = (target: Server, id: string) => join(target.dataDir, ".backups", "uploads", `${id}.seirabackup`);

/** The file that arrived is the export, byte for byte; then it is installed and the new server restarted. */
async function install(scenario: string, target: Server, id: string, code: MoveCode) {
  const status = await moveUntil(target, id, (current) => current.state === "ready");
  expect(status).toEqual({ state: "ready", received: code.bytes, total: code.bytes });
  const arrived = readFileSync(pulledFile(target, id));
  expect(arrived.length).toBe(code.bytes);
  expect(sha256(arrived)).toBe(code.sha256);
  evidence(scenario, "arrived file equals the export", { bytes: arrived.length, sha256: sha256(arrived) });
  const preview = await target.ok("POST", "/api/workspace-backup/preview", { id, password: PASSWORD });
  await target.ok("POST", "/api/workspace-backup/restore", { id: preview.id, confirmation: "REPLACE" });
  await target.kill("SIGTERM");
  await target.start();
  expect((await target.ok("GET", "/api/workspace-backup/status")).lastRestoreId).toBe(preview.id);
}

/**
 * A proxy between the two servers. Each step applies to one download request, in order: the answer stops at byte `at` of
 * the export and the connection is then broken, or held open until `release`.
 */
async function faultyProxy(target: string, exportId: string) {
  const steps: Array<{ at: number; action: "cut" | "hold" }> = [];
  const starts: number[] = [];
  let held: ServerResponse | undefined;
  const download = `/api/workspace-backup/download/${exportId}`;
  const routines = `/api/workspace-backup/move-out/${exportId}/routines`;
  const server = createServer(async (req, res) => {
    if (req.url !== download && req.url !== routines) { res.writeHead(404).end(); return; }
    const step = req.url === download ? steps.shift() : undefined;
    const start = Number(/^bytes=(\d+)-/u.exec(req.headers.range ?? "")?.[1] ?? 0);
    if (req.url === download) starts.push(start);
    try {
      const answer = await fetch(`${target}${req.url}`, {
        headers: { authorization: req.headers.authorization ?? "", ...(req.headers.range ? { range: req.headers.range } : {}) },
      });
      const bytes = Buffer.from(await answer.arrayBuffer());
      res.writeHead(answer.status, Object.fromEntries([...answer.headers].filter(([name]) => name.startsWith("content-"))));
      if (!step || !answer.ok) { res.end(bytes); return; }
      res.flushHeaders();
      const part = bytes.subarray(0, Math.max(0, step.at - start));
      const stop = () => {
        if (step.action === "hold") held = res;
        else setTimeout(() => res.destroy(), 100);
      };
      if (part.length) res.write(part, stop);
      else stop();
    } catch { res.destroy(); }
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    steps,
    starts,
    release: () => { held?.destroy(); held = undefined; },
    close: () => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); }),
  };
}

/** A seeded old server, a new server with a bot of its own, and what both hold before the move. */
async function withTwoServers(
  scenario: string,
  run: (context: {
    source: Server; target: Server; files: SeededFile[];
    sourceBefore: Awaited<ReturnType<typeof inventory>>; targetBefore: Awaited<ReturnType<typeof inventory>>;
  }) => Promise<void>,
) {
  const source = await startServer();
  let target: Server | undefined;
  try {
    target = await startServer();
    const { markers, files } = await seed(source);
    await runControlSeira(["new-bot", "--name", "Original destination", "--url", target.url]);
    const sourceBefore = await inventory(source, files);
    const targetBefore = await inventory(target, files);
    const sent = JSON.stringify((await source.ok("GET", "/api/bots?messages=200")).bots);
    for (const marker of markers) expect(sent).toContain(marker);
    expect(sourceBefore.uniqueMessageIds).toBe(sourceBefore.messages);
    expect(sourceBefore.routines).toBe(1);
    expect(Object.values(sourceBefore.files)).not.toContain("missing");
    expect(Object.values(targetBefore.files)).toEqual(["missing", "missing", "missing"]);
    evidence(scenario, "old server before", sourceBefore);
    evidence(scenario, "new server before", targetBefore);
    await run({ source, target, files, sourceBefore, targetBefore });
    const sourceAfter = await inventory(source, files);
    expect(sourceAfter).toEqual(sourceBefore);
    evidence(scenario, "old server after", sourceAfter);
  } finally {
    await target?.close();
    await source.close();
  }
}

describe("an interrupted move between two servers", () => {
  it.skipIf(process.platform === "win32")("resumes after repeated cuts, and a second run of the same move adds nothing", () => withTwoServers(
    "cuts", async ({ source, target, files, sourceBefore, targetBefore }) => {
      const oldBots = readFileSync(join(target.dataDir, "bots.json"));
      const code = await moveCode(source);
      expect(code.bytes).toBeGreaterThan(LARGE_FILE_BYTES);
      const proxy = await faultyProxy(source.url, code.id);
      const cuts = [0, Math.floor(code.bytes / 4), Math.floor(code.bytes / 2), code.bytes - 1];
      proxy.steps.push(...cuts.map((at) => ({ at, action: "cut" as const })));
      try {
        const id = await startMove(target, proxy.url, code);
        await moveUntil(target, id, (status) => status.state === "ready");
        evidence("cuts", "cut points and where each request started", { total: code.bytes, cuts, starts: proxy.starts });
        expect(proxy.starts).toHaveLength(cuts.length + 1);
        expect(proxy.starts).toEqual([...proxy.starts].sort((a, b) => a - b));
        for (const [index, at] of cuts.entries()) expect(proxy.starts[index + 1]).toBeLessThanOrEqual(at);
        expect(proxy.starts.at(-1)).toBeGreaterThan(0);
        expect(await inventory(target, files)).toEqual(targetBefore);
        await install("cuts", target, id, code);
      } finally { await proxy.close(); }
      const first = await inventory(target, files);
      expect(first).toEqual(sourceBefore);
      evidence("cuts", "new server after the move", first);
      const { safetyCopyPath } = await target.ok("GET", "/api/workspace-backup/status");
      expect(readFileSync(join(safetyCopyPath, "data", "bots.json"))).toEqual(oldBots);

      await install("cuts", target, await startMove(target, source.url, code), code);
      const second = await inventory(target, files);
      expect(second).toEqual(sourceBefore);
      evidence("cuts", "new server after the same move again", second);
    }), TIMEOUT_MS);

  it.skipIf(process.platform === "win32")("starts again with the same code after the new server dies mid-pull", () => withTwoServers(
    "new-server-dies", async ({ source, target, files, sourceBefore, targetBefore }) => {
      const code = await moveCode(source);
      const half = Math.floor(code.bytes / 2);
      const proxy = await faultyProxy(source.url, code.id);
      proxy.steps.push({ at: half, action: "hold" });
      try {
        const interrupted = await startMove(target, proxy.url, code);
        await moveUntil(target, interrupted, (status) => status.received === half);
        await target.kill("SIGKILL");
        proxy.release();
        expect(statSync(pulledFile(target, interrupted)).size).toBe(half);
        await target.start();

        // The half file is never taken for a backup.
        expect((await target.api("GET", `/api/workspace-backup/move-in/${interrupted}`)).status).toBe(404);
        expect((await target.api("POST", "/api/workspace-backup/preview", { id: interrupted, password: PASSWORD })).status).toBe(404);
        expect((await target.ok("GET", "/api/workspace-backup/status")).moveInId).toBeUndefined();
        expect(await inventory(target, files)).toEqual(targetBefore);
        evidence("new-server-dies", "after the restart", {
          total: code.bytes, received: half, halfFileStillOnDisk: existsSync(pulledFile(target, interrupted)),
        });

        const id = await startMove(target, proxy.url, code);
        await moveUntil(target, id, (status) => status.state === "ready");
        evidence("new-server-dies", "where each request started", proxy.starts);
        await install("new-server-dies", target, id, code);
      } finally { await proxy.close(); }
      const after = await inventory(target, files);
      expect(after).toEqual(sourceBefore);
      evidence("new-server-dies", "new server after the move", after);
    }), TIMEOUT_MS);

  it.skipIf(process.platform === "win32")("fails cleanly after the old server dies mid-pull, and a new export moves everything", () => withTwoServers(
    "old-server-dies", async ({ source, target, files, sourceBefore, targetBefore }) => {
      const code = await moveCode(source);
      const half = Math.floor(code.bytes / 2);
      const proxy = await faultyProxy(source.url, code.id);
      proxy.steps.push({ at: half, action: "hold" });
      try {
        const interrupted = await startMove(target, proxy.url, code);
        await moveUntil(target, interrupted, (status) => status.received === half);
        await source.kill("SIGKILL");
        await source.start();
        proxy.release();
        const status = await moveUntil(target, interrupted, (current) => current.state === "failed");
        expect(status.error).toBe("The old server no longer offers this backup. Start the move again on the old server.");
        expect(existsSync(pulledFile(target, interrupted))).toBe(false);
        expect((await target.api("POST", "/api/workspace-backup/preview", { id: interrupted, password: PASSWORD })).status).toBe(404);
        expect(await inventory(target, files)).toEqual(targetBefore);
        evidence("old-server-dies", "the interrupted move", { total: code.bytes, status, starts: proxy.starts });
      } finally { await proxy.close(); }

      const next = await moveCode(source);
      expect(next.id).not.toBe(code.id);
      await install("old-server-dies", target, await startMove(target, source.url, next), next);
      const after = await inventory(target, files);
      expect(after).toEqual(sourceBefore);
      evidence("old-server-dies", "new server after the move", after);
    }), TIMEOUT_MS);
});
