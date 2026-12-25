import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it } from "vitest";

import { acceptedWireNames } from "../electron/phone-wire-names.mjs";
import { runControlSeira, verificationServerArgs, verificationServerEnvironment } from "../scripts/control-seira.ts";
import { restartPolicy } from "./restart.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";

// A real server with a 256 MB old space runs out of heap while clients write to it in parallel. It must die loudly,
// keep its files whole, keep every write it had already confirmed, and start again on the same data.
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const HEAP_LIMIT_MB = 256;
const WRITERS = 4;

// The writes alone would take far too long to fill the heap, so the pressure is synthetic: once the flag file exists,
// half a megabyte of heap is kept every 10 ms, slow enough for requests to go on landing while memory runs out.
// Each array stays under 100,000 slots: V8 stores a longer preallocated one as a slow dictionary.
const ballast = (flag: string) => `
import { existsSync } from "node:fs";
import { isMainThread } from "node:worker_threads";
if (isMainThread) {
  const held = [];
  setInterval(() => {
    if (existsSync(${JSON.stringify(flag)})) held.push(new Array(64 * 1024).fill(held.length));
  }, 10).unref();
}
`;

// Windows ends an out-of-memory process without the signal this checks.
it.skipIf(process.platform === "win32")("dies clearly when the heap is exhausted under parallel writes, and loses no confirmed write", async () => {
  const port = await freePortBlock([0, 1]);
  const dataDir = mkdtempSync(join(tmpdir(), "seira-heap-"));
  mkdirSync(join(dataDir, "tmp"), { recursive: true });
  writeFileSync(join(dataDir, "config.json"), JSON.stringify({ language: "en", instances: { claude: {
    driver: "claudeAgent", displayName: "Verification fixture", config: { cli: join(ROOT, "server", "testing", "fake-claude-cli.ts") },
  } } }, null, 2));
  const flagPath = join(dataDir, "fill-heap");
  const ballastPath = join(dataDir, "ballast.mjs");
  writeFileSync(ballastPath, ballast(flagPath));
  const logPath = join(dataDir, "server.log");
  const url = `http://127.0.0.1:${port}`;
  let child: ChildProcess | undefined;

  const start = async (nodeArgs: string[]) => {
    const env = verificationServerEnvironment(process.env, dataDir, port);
    const log = openSync(logPath, "a", 0o600);
    child = spawn(process.execPath, [`--max-old-space-size=${HEAP_LIMIT_MB}`, ...nodeArgs, ...verificationServerArgs(env)],
      { cwd: ROOT, env, stdio: ["ignore", log, log] });
    closeSync(log);
    await expect.poll(async () => {
      if (child!.exitCode !== null || child!.signalCode !== null) throw new Error(readFileSync(logPath, "utf8").slice(-4_000));
      try {
        const body = await (await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1_000) })).json() as { app?: string };
        return acceptedWireNames("healthApp").includes(body.app ?? "");
      } catch {
        return false;
      }
    }, { timeout: 30_000, interval: 150 }).toBe(true);
  };

  const request = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${url}${path}`, {
      method, headers: { "content-type": "application/json", origin: url }, signal: AbortSignal.timeout(30_000),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, value: await response.json() as any };
  };

  try {
    await start(["--import", pathToFileURL(ballastPath).href]);
    const bots: { id: string; threadId: string }[] = [];
    for (let index = 0; index < WRITERS; index++) {
      const { bot } = await runControlSeira(["new-bot", "--name", `Writer ${index}`, "--url", url]) as { bot: { id: string; activeTaskId: string } };
      bots.push({ id: bot.id, threadId: bot.activeTaskId });
    }

    // What the server answered with success: each of these must still be there after the crash.
    const confirmed = { routines: [] as string[], webhooks: [] as string[], messages: [] as { threadId: string; id: string }[] };
    for (const bot of bots) {
      const sent = await request("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `Synthetic note for ${bot.id}.` });
      expect(sent.status, JSON.stringify(sent.value)).toBe(202);
      confirmed.messages.push({ threadId: bot.threadId, id: sent.value.message.id });
    }

    const refused: string[] = [];
    const unanswered: string[] = [];
    const write = async (bot: { id: string }) => {
      for (let count = 0; ; count++) {
        const routine = count % 2 === 0;
        const name = `${routine ? "Routine" : "Webhook"} ${bot.id.slice(0, 8)} ${count}`;
        const input = { name, prompt: `${name}: reply with one line.`, botId: bot.id };
        let answer: Awaited<ReturnType<typeof request>>;
        try {
          answer = await request("POST", routine ? "/api/routines" : "/api/webhooks",
            routine ? { ...input, schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 } } : input);
        } catch (error) {
          unanswered.push(String(error));
          return; // The server is gone; a write without an answer was never confirmed.
        }
        if (answer.status !== 201) {
          refused.push(`${answer.status} ${JSON.stringify(answer.value)}`);
          return;
        }
        if (routine) confirmed.routines.push(answer.value.routine.id);
        else confirmed.webhooks.push(answer.value.webhook.id);
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    };
    const writing = Promise.all(bots.map(write));
    // A writer that stops early is silent, so a short count alone cannot tell a slow server from a failed write.
    await expect.poll(() => confirmed.routines.length + confirmed.webhooks.length, { timeout: 30_000 }).toBeGreaterThanOrEqual(2 * WRITERS)
      .catch((error: unknown) => {
        const why = `refused: ${refused.join(" | ") || "none"}; unanswered: ${unanswered.join(" | ") || "none"}`;
        throw new Error(`${why}\n${readFileSync(logPath, "utf8").slice(-2_000)}`, { cause: error });
      });
    const beforePressure = confirmed.routines.length + confirmed.webhooks.length;

    const exited = once(child!, "exit", { signal: AbortSignal.timeout(60_000) });
    writeFileSync(flagPath, "");
    const [code, signal] = await exited;
    await writing;

    // Loud: the process ends on V8's abort and says why, and the launcher's policy counts that as a crash to restart.
    expect(signal ?? code, readFileSync(logPath, "utf8").slice(-4_000)).toBe("SIGABRT");
    expect(readFileSync(logPath, "utf8")).toContain("JavaScript heap out of memory");
    expect(restartPolicy().again(code, false, signal)).toBe(true);
    expect(refused).toEqual([]);
    expect(confirmed.routines.length + confirmed.webhooks.length).toBeGreaterThan(beforePressure);

    // Whole: every file parses and the message database passes its own check, before any restart can repair them.
    const saved = (file: string) => JSON.parse(readFileSync(join(dataDir, file), "utf8"));
    const ids = (records: { id: string }[]) => new Set(records.map((record) => record.id));
    const savedBots = ids(saved("bots.json"));
    const savedRoutines = ids(saved("routines.json").routines);
    const savedWebhooks = ids(saved("webhooks.json").webhooks);
    expect(bots.filter((bot) => !savedBots.has(bot.id))).toEqual([]);
    expect(confirmed.routines.filter((id) => !savedRoutines.has(id))).toEqual([]);
    expect(confirmed.webhooks.filter((id) => !savedWebhooks.has(id))).toEqual([]);
    const database = new DatabaseSync(join(dataDir, "messages.db"));
    try {
      expect(database.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
    } finally {
      database.close();
    }

    // Back: the same data starts again under the same limit, serves every confirmed write and takes a new one.
    await start([]);
    const routines = ids((await request("GET", "/api/routines")).value.routines);
    const webhooks = ids((await request("GET", "/api/webhooks")).value.webhooks);
    expect(confirmed.routines.filter((id) => !routines.has(id))).toEqual([]);
    expect(confirmed.webhooks.filter((id) => !webhooks.has(id))).toEqual([]);
    for (const { threadId, id } of confirmed.messages) {
      const { value } = await request("GET", `/api/threads/${threadId}/messages?limit=100`);
      expect(ids(value.messages)).toContain(id);
    }
    const after = await request("POST", "/api/webhooks", { name: "After restart", prompt: "Reply with one line.", botId: bots[0]!.id });
    expect(after.status, JSON.stringify(after.value)).toBe(201);
  } finally {
    await waitForExit(child, { signal: "SIGTERM", graceMs: 15_000 });
    await removeTempDir(dataDir);
  }
}, 120_000);
