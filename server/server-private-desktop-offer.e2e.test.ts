// A standalone server whose container runtime runs but whose Private desktop image was never prepared, with the container
// boundary replaced (group-local-vm-hooks.mjs): the bot can offer the Private desktop, nothing downloads until the person
// answers, and after they agree the next pick prepares the image, makes the desktop and continues the request on it.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { writeFileAtomic } from "./atomic.ts";
import { LOCAL_VM_PREPARING } from "./desktop-updates.ts";
import { LOCAL_VM_DOWNLOAD_ASK } from "./surface.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

describe.skipIf(process.platform === "win32")("a standalone server's Private desktop that needs its first download", () => {
  let home = "";
  let data = "";
  let stateFile = "";
  let dumpDir = "";
  let finishFile = "";
  let output = "";
  let child: ChildProcess | null = null;
  let base = "";

  const readVm = () => JSON.parse(readFileSync(stateFile, "utf8"));
  const actions = () => (readVm().actions ?? []).map((entry: { action: string }) => entry.action) as string[];
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(base + path, {
      method, headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() as any };
  };
  const apiOk = async (method: string, path: string, body?: unknown) => {
    const result = await api(method, path, body);
    expect(result.status, `${method} ${path}: ${JSON.stringify(result.body)}`).toBeLessThan(400);
    return result.body;
  };
  async function until<T>(read: () => T | Promise<T>, accept: (value: T) => boolean, what: string, timeoutMs = 20_000): Promise<T> {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const value = await read();
      if (accept(value)) return value;
      if (Date.now() >= end) throw new Error(`${what} never happened: ${JSON.stringify(value)}\n${output.slice(-2000)}`);
      await new Promise(resolve => setTimeout(resolve, 40));
    }
  }
  const dumpFor = (text: string) => until<any>(() => {
    for (const name of readdirSync(dumpDir).filter((entry) => entry.endsWith(".json"))) {
      try {
        const sent = JSON.parse(readFileSync(join(dumpDir, name), "utf8"));
        if (JSON.stringify(sent.prompt ?? "").includes(text)) return sent;
      } catch { /* written atomically, but a file may vanish between listing and reading */ }
    }
    return null;
  }, Boolean, `the turn for "${text}"`);
  const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=100`)).body.messages as any[];
  const idle = (botId: string, threadId: string) => until(() => api("GET", "/api/bots?messages=0").then(({ body }) =>
    body.bots.find((bot: any) => bot.id === botId)?.tasks.find((task: any) => task.threadId === threadId)), task => !task?.busy, "the turn ending");
  const finish = async (botId: string, threadId: string) => {
    writeFileSync(finishFile, "finish");
    await idle(botId, threadId);
    rmSync(finishFile, { force: true });
  };
  const select = (token: string, surface?: string) => fetch(`${base}/api/internal/computer/select`, {
    method: surface ? "POST" : "GET", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(surface ? { body: JSON.stringify({ surface }) } : {}),
  }).then(async (response) => ({ status: response.status, body: await response.json() as any }));

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "seira-server-desktop-offer-"));
    data = join(home, "data");
    stateFile = join(home, "vm.json");
    dumpDir = join(home, "dumps");
    finishFile = join(home, "finish");
    mkdirSync(data);
    mkdirSync(dumpDir);
    mkdirSync(join(home, "static", "assets"), { recursive: true });
    writeFileSync(join(home, "static", "index.html"), "<title>Server desktop offer</title>");
    writeFileSync(join(home, "static", "assets", "test.css"), "body{}");
    writeFileAtomic(stateFile, JSON.stringify({ containers: [], imageMissing: true }));
    writeFileSync(join(data, "config.json"), JSON.stringify({ instances: { claude: {
      driver: "claudeAgent", config: { cli: join(ROOT, "server/testing/fake-claude-cli.ts") },
      environment: { FAKE_CLAUDE_MODE: "slow", FAKE_CLAUDE_DUMP_DIR: dumpDir, FAKE_CLAUDE_SLOW_FINISH_GATE: finishFile },
    } } }));
    const port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    // No desktop-parent import: a server the desktop app did not launch, as on a VPS.
    const proc = spawn(process.execPath, ["--import", pathToFileURL(join(ROOT, "server/testing/group-local-vm-hooks.mjs")).href,
      join(ROOT, "server/index.ts")], {
      cwd: ROOT, env: {
        PATH: dirname(process.execPath), ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
        HOME: home, USERPROFILE: home, SEIRA_DATA_DIR: data,
        APPDATA: join(home, "appdata"), LOCALAPPDATA: join(home, "localappdata"),
        TEMP: home, TMP: home, TMPDIR: home,
        SEIRA_PORT: String(port), SEIRA_WEBHOOK_PORT: String(port + 1), SEIRA_STATIC_DIR: join(home, "static"), SEIRA_TEST_VM_STATE: stateFile,
        SEIRA_TEST_SEALED_PATH: "1",
      }, stdio: ["ignore", "pipe", "pipe"],
    });
    child = proc;
    proc.stdout!.on("data", chunk => { output += chunk; });
    proc.stderr!.on("data", chunk => { output += chunk; });
    await until(async () => {
      if (proc.exitCode !== null) throw new Error(`server exited during boot:\n${output}`);
      try { return (await fetch(base + "/api/health")).ok; } catch { return false; }
    }, Boolean, "the server starting");
    const seeded = (await apiOk("GET", "/api/bots?messages=0")).bots.find((bot: any) => bot.chiefOfStaff);
    if (seeded) await apiOk("PATCH", `/api/bots/${seeded.id}`, { chiefOfStaff: false });
  }, 60_000);
  afterAll(async () => {
    if (child) {
      writeFileSync(finishFile, "finish");
      await waitForExit(child, { signal: "SIGTERM" });
    }
    if (home) await removeTempDir(home);
  });

  it("offers the Private desktop, downloads nothing until the person agrees, then prepares it and continues there", async () => {
    const { bot } = await apiOk("POST", "/api/bots", { name: "Server Desk Bot", browser: false });
    const { task } = await apiOk("POST", `/api/bots/${bot.id}/tasks`, {});
    const threadId = task.threadId as string;
    await apiOk("POST", `/api/bots/${bot.id}/messages`, { text: "Open the shop dashboard on this computer.", threadId });
    const first = await dumpFor("Open the shop dashboard on this computer.");
    expect(first.mcpConfig?.mcpServers?.computer).toBeUndefined();
    expect(first.systemPrompt).toContain("marks its Private desktop with download, ask the person before you select it");
    const firstToken = first.mcpConfig.mcpServers.agents.env.SEIRA_COMMS_TOKEN as string;

    const offered = await select(firstToken);
    expect(offered.body.options.find((option: any) => option.surface === "vm"))
      .toMatchObject({ available: true, ready: false, canCreate: true, download: true });
    expect(offered.body.options.some((option: any) => option.surface === "local")).toBe(false);
    const auto = await select(firstToken, "auto");
    expect(auto.body.surface).not.toBe("vm");
    const asked = await select(firstToken, "vm");
    expect(asked).toMatchObject({ status: 409, body: { error: LOCAL_VM_DOWNLOAD_ASK } });
    expect(actions()).toEqual([]);
    await finish(bot.id, threadId);
    expect(actions()).toEqual([]);

    await apiOk("POST", `/api/bots/${bot.id}/messages`, { text: "Yes, download it.", threadId });
    const second = await dumpFor("Yes, download it.");
    const picked = await select(second.mcpConfig.mcpServers.agents.env.SEIRA_COMMS_TOKEN as string, "vm");
    expect(picked).toMatchObject({ status: 200, body: { status: "pending", surface: "vm" } });
    expect(actions()).toEqual([]);
    writeFileSync(finishFile, "finish");

    const continued = await dumpFor("The computer selection is now");
    rmSync(finishFile, { force: true });
    expect(continued.mcpConfig.mcpServers.computer.args.some((arg: string) => arg.includes("container-mcp"))).toBe(true);
    expect(actions()).toEqual(["pull", "run"]);
    const lines = await messages(threadId);
    expect(lines.filter((line) => line.tool?.name === LOCAL_VM_PREPARING)).toHaveLength(1);
    expect(lines.filter((line) => String(line.tool?.name ?? "").startsWith("error:"))).toEqual([]);
    await finish(bot.id, threadId);
  }, 90_000);
});
