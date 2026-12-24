// Tasks that change files, run by the real drivers through the bot box: with a stand-in for bubblewrap that lets
// everything through, so that only Seira's own checks are left, and in the real box where it can run.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ApprovalMode } from "../../shared/approval-mode.ts";
import { botBox, defaultCodeRoots } from "../bot-box/box.ts";
import { detectBox } from "../bot-box/detect.ts";
import type { BoxPlan } from "../bot-box/plan.ts";
import { ensureDirs } from "../config.ts";
import type { ProviderInstance } from "../contracts.ts";
import { runInTurn, withTurnScope } from "../crash-guard.ts";
import { CustomAcpDriver } from "../drivers/acp/custom.ts";
import { createOpenCodeDriver } from "../drivers/acp/opencode-go.ts";
import { ClaudeDriver } from "../drivers/claude.ts";
import { CodexDriver } from "../drivers/codex.ts";
import { OpenAICompatDriver } from "../drivers/openai-compat.ts";
import { boxedSpawn, type CliOwner, type CliSpawnOptions } from "../procs.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import type { PlannedTask } from "./plan.ts";
import { subagentEngines } from "./plan.ts";
import { createTaskRunner, type TaskRunnerOptions } from "./run-task.ts";
import { createGroupWorkspaces, type GroupWorkspaces } from "./workspaces.ts";
import { BINDING, bound } from "../testing/provider-binding.ts";

const FAKE = (name: string) => join(dirname(fileURLToPath(import.meta.url)), "..", "testing", name);
const PATH = `${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`;
const quoted = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

let root: string, folder: string, dataDir: string, spaces: string;
let workspaces: GroupWorkspaces;
const disposals: Array<() => unknown> = [];

beforeEach(() => {
  ensureDirs();
  root = realpathSync(mkdtempSync(join(tmpdir(), "seira-run-writer-")));
  dataDir = join(root, "home", ".seira");
  folder = join(root, "home", "project");
  spaces = join(root, "spaces");
  for (const dir of [dataDir, join(folder, "api"), join(root, "bin")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(folder, "notes.md"), "the person's notes");
  writeFileSync(join(folder, "api", "a.txt"), "a");
  workspaces = createGroupWorkspaces({ storeDir: join(dataDir, "subagent-groups"), workspacesDir: spaces, dataDir, box: botBox });
});
afterEach(async () => {
  for (const dispose of disposals.splice(0).reverse()) await dispose();
  await botBox.stop();
  await workspaces.remove("group"); // its copies are read-only
  removeTempDir(root);
});

const left = () => existsSync(join(spaces, "group")) ? readdirSync(join(spaces, "group")) : [];
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

type Engine = { driverKind: string; model: string; level: ApprovalMode; create(cli: string): Promise<ProviderInstance>; fake: string; env: Record<string, string>; hang: Record<string, string>; asks: Record<string, string> };
const CLAUDE_ASKS = { FAKE_CLAUDE_MODE: "hang", FAKE_CLAUDE_ELICIT: JSON.stringify({ mcp_server_name: "github", message: "Allow access?", mode: "form", requested_schema: { type: "object", properties: {} } }) };
const engines: Array<[string, Engine]> = [
  ["Claude Code (native)", {
    // Claude Code refuses Full access to an administrator, whom a test may run as.
    driverKind: "claudeAgent", model: "claude-opus-5-5", level: "edits", fake: "fake-claude-cli.ts", env: { FAKE_CLAUDE_VERSION: "2.1.330" }, hang: { FAKE_CLAUDE_MODE: "hang" }, asks: CLAUDE_ASKS,
    create: async (cli) => ClaudeDriver.create({ instanceId: "one", displayName: "Claude", environment: {}, enabled: true, config: { cli, permissionMode: "auto" } }),
  }],
  ["Codex (native)", {
    driverKind: "codex", model: "gpt-5.6-sol", level: "full", fake: "fake-codex-app-server.ts", env: { FAKE_CODEX_MCP_OVERRIDES: "1" }, hang: { FAKE_CODEX_COMMAND_GATE: "/nowhere" }, asks: { FAKE_CODEX_MODE: "approval" },
    create: async (cli) => CodexDriver.create({ instanceId: "one", displayName: "Codex", environment: { CODEX_HOME: join(root, "home", ".codex") }, enabled: true, config: { cli, fullAuto: false } }),
  }],
  ["an ACP agent", {
    driverKind: "customAcp", model: "agent-default", level: "full", fake: "fake-acp-cli.ts", env: {}, hang: { FAKE_ACP_MODE: "hang" }, asks: { FAKE_ACP_MODE: "question" },
    create: async (cli) => CustomAcpDriver.create({ instanceId: "one", displayName: "Agent", environment: {}, enabled: true, config: CustomAcpDriver.decodeConfig({ cli }) }),
  }],
];

const OPENCODE: [string, Engine] = ["OpenCode (ACP, with rules of its own)", {
  driverKind: "opencodeGo", model: "opencode/big-pickle", level: "full", fake: "fake-acp-cli.ts", env: { FAKE_ACP_MODELS: "opencode/big-pickle" }, hang: {}, asks: {},
  create: async (cli) => createOpenCodeDriver(async () => ({ default: "opencode/big-pickle", options: [{ id: "opencode/big-pickle", label: "Pickle" }] }))
    .create({ instanceId: "one", displayName: "OpenCode", environment: { HOME: join(root, "home") }, enabled: true, config: { cli, fullAuto: false } }),
}];

const task = (engine: Engine, more: Partial<PlannedTask> = {}): PlannedTask => ({
  id: "write", title: "Write", instructions: "Change the API.", job: "write", access: "write", writes: ["api"], after: [],
  selection: { instanceId: "one", model: engine.model }, approvalMode: engine.level, provider: BINDING, skipped: [], ...more,
});

/** An engine that first runs `script` in its folder, as a tool of it would, and then answers as the fixture does. */
async function start(engine: Engine, script: string, env: Record<string, string> = {}) {
  const cli = join(root, "bin", "engine");
  const lines = Object.entries({ ...engine.env, ...env }).map(([name, value]) => `export ${name}=${quoted(value)}`);
  writeFileSync(cli, `#!/bin/sh\n${lines.join("\n")}\ncase "$PWD" in ${spaces}/*) ( ${script} ) 2>/dev/null;; esac\nexec ${quoted(process.execPath)} ${quoted(FAKE(engine.fake))} "$@"\n`);
  chmodSync(cli, 0o755);
  const instance = withTurnScope(await engine.create(cli));
  // The box is what is looked at here, also for an engine that no plan can use yet because it cannot name its account.
  instance.identity ??= async () => ({ endpoint: "one", account: "one" });
  disposals.push(() => instance.dispose());
  return instance;
}

function runner(engine: Engine, instance: ProviderInstance, more: Partial<TaskRunnerOptions> = {}) {
  const answers: string[] = [], plans: BoxPlan[] = [];
  const respond = instance.adapter.respondToRequest;
  instance.adapter.respondToRequest = (threadId, requestId, decision) => { answers.push(decision.behavior); return respond(threadId, requestId, decision); };
  const registry = { get: () => instance };
  const described = [{ instanceId: "one", driverKind: engine.driverKind, displayName: "One", enabled: true, snapshot: { state: "available" as const, authenticated: true }, models: { default: engine.model, options: [{ id: engine.model, label: "M" }] } }];
  const holds: GroupWorkspaces["holds"] = (groupId, open, plan) => { plans.push(plan); return workspaces.holds(groupId, open, plan); };
  const { run } = createTaskRunner({
    registry, bind: async () => bound(instance), current: async () => ({ engines: subagentEngines(described, registry), bound: bound(instance), authority: { models: [{ instanceId: "one" }], approvalMode: "full", mayWrite: true } }),
    folder: () => folder, workspaces: { ...workspaces, holds }, spending: { start: () => ({ ok: true, count: () => {} }), reached: () => false }, log: () => {}, ...more,
  });
  return {
    answers, plans,
    run: (plan: PlannedTask, signal = new AbortController().signal) => run({ groupId: "group", chat: { botId: "chief", threadId: "chat" }, approvedBy: "p_ada", task: plan, start: 1, prerequisites: [], writers: [], signal }),
  };
}
/** What a later task would get of it. */
const stored = async (path: string) => readFileSync(join((await workspaces.openReader("group", "reader", ["write"])).cwd, path), "utf8");
const nothingStored = () => expect(workspaces.openReader("group", "reader", ["write"])).rejects.toMatchObject({ code: "no_output" });

const real = process.platform === "win32" ? null : detectBox({ env: { PATH, SEIRA_BOT_BOX: "1" } });
const boxes = { "a stand-in for the box": false, "the real box": true };

for (const [boxName, isReal] of Object.entries(boxes)) {
  describe.skipIf(process.platform === "win32" || (isReal && real?.box !== "bwrap"))(`a task that changes files, in ${boxName}`, () => {
    beforeEach(async () => {
      const standIn = join(root, "bin", "bwrap");
      writeFileSync(standIn, `#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done; shift\nexec "$@"\n`);
      chmodSync(standIn, 0o755);
      const { box } = await botBox.start({
        dataDir, home: join(root, "home"), port: 1, denyEnv: new Set(), env: { PATH, SEIRA_BOT_BOX: "1" }, log: () => {}, codeRoots: [...defaultCodeRoots(), join(root, "bin")],
        ...(isReal ? {} : { detect: () => ({ box: "bwrap" as const, reason: null, tools: { bwrap: standIn, socat: "/usr/bin/true" } }) }),
      });
      expect(box).toBe("bwrap");
    });

    it.each([...engines, OPENCODE])("keeps what %s wrote in its paths, once its process has stopped", async (_name, engine) => {
      const instance = await start(engine, `echo $$ > api/pid; echo new > api/new.txt; echo "$0" > api/a.txt`);
      const { run, plans } = runner(engine, instance);
      expect(await run(task(engine))).toEqual({ ok: true, text: expect.any(String), changes: { state: "kept", files: 3 } });
      expect(plans.length).toBeGreaterThan(0);
      if (!isReal) expect(alive(Number(await stored("api/pid")))).toBe(false);
      expect(await stored("api/new.txt")).toBe("new\n");
      expect(readFileSync(join(folder, "api/a.txt"), "utf8")).toBe("a");
      expect(readdirSync(join(folder, "api"))).toEqual(["a.txt"]);
      expect(left()).toEqual(["reader"]);
      // Kept for the person, who has it only once they bring it in.
      expect(await workspaces.bring("group", task(engine), folder, () => true)).toEqual({ ok: true });
      expect(readdirSync(join(folder, "api")).sort()).toEqual(["a.txt", "new.txt", "pid"]);
    }, 60_000);

    it.skipIf(isReal)("runs Claude Code at the approved level, with no rule of its own against the task's paths", async () => {
      const [, engine] = engines[0]!, dump = join(root, "dump.json");
      expect(await runner(engine, await start(engine, "true", { FAKE_CLAUDE_DUMP: dump })).run(task(engine))).toMatchObject({ ok: true });
      const { argv, settings } = JSON.parse(readFileSync(dump, "utf8"));
      expect(argv[argv.indexOf("--permission-mode") + 1]).toBe("acceptEdits");
      expect(argv).not.toContain("--restricted");
      expect(JSON.stringify(settings.permissions.deny ?? [])).not.toContain(spaces);
      expect(settings.permissions).toMatchObject({ blockReadsOutsideWorkingDirectories: true, blockWritesOutsideWorkingDirectories: true });
    }, 60_000);

    it.each(engines)("keeps nothing that %s wrote outside its paths", async (_name, engine) => {
      const instance = await start(engine, `echo new > api/new.txt; echo changed > notes.md`);
      const result = await runner(engine, instance).run(task(engine));
      if (isReal) {
        expect(result).toMatchObject({ ok: true });
        expect(await stored("notes.md")).toBe("the person's notes");
      } else {
        expect(result).toEqual({ ok: false, outcome: "denied", text: expect.stringMatching(/^Its changes were not kept: .*not allowed to change: notes\.md\.$/) });
        await nothingStored();
      }
      expect(readFileSync(join(folder, "notes.md"), "utf8")).toBe("the person's notes");
    }, 60_000);

    it.each(engines)("keeps nothing of %s when it is cancelled", async (_name, engine) => {
      const instance = await start(engine, `echo new > api/new.txt`, engine.hang);
      const abort = new AbortController();
      const result = runner(engine, instance).run(task(engine), abort.signal);
      await vi.waitFor(() => expect(readFileSync(join(spaces, "group", "write", "api", "new.txt"), "utf8")).toBe("new\n"), { timeout: 20_000 });
      abort.abort();
      expect(await result).toEqual({ ok: false, outcome: "provider_error", text: "Stopped." });
      await nothingStored();
      expect(left()).toEqual([]);
    }, 60_000);

    it.each(engines)("refuses what %s asks a person for", async (_name, engine) => {
      const instance = await start(engine, "true", engine.asks);
      const { run, answers } = runner(engine, instance);
      const abort = new AbortController();
      // Codex asks below Full access only.
      const result = run(task(engine, engine.driverKind === "codex" ? { approvalMode: "ask" } : {}), abort.signal);
      await vi.waitFor(() => expect(answers).toEqual([engine.driverKind === "customAcp" ? "answer" : "deny"]), { timeout: 20_000 });
      abort.abort();
      await result;
    }, 60_000);

    it("lets Full access answer an ACP agent's permission request, except for what the safety floor blocks", async () => {
      const [, engine] = engines[2]!;
      vi.stubEnv("SEIRA_SAFETY_FLOOR", "1");
      try {
        for (const [command, answer] of [["echo hi", "allow"], ["rm -rf /", "deny"]] as const) {
          const instance = await start(engine, "true", { FAKE_ACP_MODE: "permission", FAKE_ACP_PERMISSION_TOOL_CALL: JSON.stringify({ kind: "execute", rawInput: { command }, title: command }) });
          const { run, answers } = runner(engine, instance);
          expect(await run(task(engine))).toMatchObject({ ok: true });
          expect(answers).toEqual([answer]);
        }
      } finally { vi.unstubAllEnvs(); }
    }, 60_000);

    it.each(engines)("starts no process of %s that the box does not hold to the task's paths", async (_name, engine) => {
      const instance = await start(engine, `echo x >> ${quoted(join(folder, "ran"))}`);
      const { run } = runner(engine, instance, { workspaces: { ...workspaces, holds: () => false } });
      expect(await run(task(engine))).toMatchObject({ ok: false, outcome: "provider_error", text: expect.stringContaining("could not keep the task to the files") });
      expect(existsSync(join(folder, "ran"))).toBe(false);
      expect(left()).toEqual([]);
      await nothingStored();
    }, 60_000);

    it.each([
      [engines[0]![1], { FAKE_CLAUDE_TRANSIENTS: "1" }, "FAKE_CLAUDE_STATE", "FAKE_CLAUDE_RETRY_SCALE"],
      [engines[1]![1], { FAKE_CODEX_LAUNCH_CRASHES: "1" }, "FAKE_CODEX_STATE", "FAKE_CODEX_RETRY_SCALE"],
    ] as const)("asks about the box again when an engine starts again ($driverKind)", async (engine, crash, state, scale) => {
      vi.stubEnv(scale, "0.001");
      try {
        for (const second of [true, false]) {
          const asked: boolean[] = [];
          const instance = await start(engine, "echo x >> api/starts", { ...crash, [state]: "api/state" });
          const holds: GroupWorkspaces["holds"] = (...args) => { asked.push(workspaces.holds(...args) && (second || asked.length === 0)); return asked.at(-1)!; };
          const result = await runner(engine, instance, { workspaces: { ...workspaces, holds } }).run(task(engine));
          expect(asked).toEqual([true, second]);
          if (second) {
            expect(result).toMatchObject({ ok: true });
            expect(await stored("api/starts")).toBe("x\nx\n");
          } else {
            expect(result).toMatchObject({ ok: false, text: expect.stringContaining("could not keep the task to the files") });
            await nothingStored();
          }
        }
      } finally { vi.unstubAllEnvs(); }
    }, 60_000);

    it.skipIf(!isReal)("gives a writer the sign-in of its own engine only", async () => {
      const home = join(root, "home"), claudeDir = join(home, ".claude");
      const probe = `cat ${claudeDir}/login > api/seen || echo none > api/seen; echo x > ${claudeDir}/made`;
      for (const [index, sees] of [[2, false], [0, true]] as const) {
        const [, engine] = engines[index]!;
        mkdirSync(claudeDir, { recursive: true, mode: 0o700 });
        writeFileSync(join(claudeDir, "login"), "synthetic-login");
        vi.stubEnv("HOME", home);
        try {
          expect(await runner(engine, await start(engine, probe)).run(task(engine))).toMatchObject({ ok: true });
        } finally { vi.unstubAllEnvs(); }
        expect((await stored("api/seen")).trim()).toBe(sees ? "synthetic-login" : "none");
        expect(existsSync(join(claudeDir, "made"))).toBe(sees);
      }
    }, 60_000);

    it.skipIf(isReal)("starts nothing for a writer's turn outside the box, or in another folder", async () => {
      const cwd = join(root, "held");
      mkdirSync(cwd);
      const folders = { limited: true, grants: [{ path: cwd, write: true }] };
      const asked: BoxPlan[] = [];
      const spawned = (options: CliSpawnOptions, owner: CliOwner) => runInTurn({ botId: "chief", threadId: "t", engine: "customAcp", held: { cwd, folders, holds: (plan) => { asked.push(plan); return true; } } },
        () => boxedSpawn({ command: "/bin/true", args: [] }, { env: { PATH }, ...options }, owner));
      for (const [options, owner] of [[{ cwd }, "bot"], [{ cwd, box: false }, "bot"], [{ cwd }, "seira"]] as const) spawned(options, owner)!.release();
      expect(asked).toHaveLength(3);
      for (const plan of asked) expect(plan.writable).toContain(cwd);
      for (const other of [folder, undefined]) expect(() => spawned({ cwd: other }, "bot")).toThrow("could not keep the task to the files");
      await botBox.stop();
      for (const [options, owner] of [[{ cwd, box: false }, "bot"], [{ cwd }, "seira"]] as const) expect(() => spawned(options, owner)).toThrow("could not keep the task to the files");
    });

    it("does not give a writer the bot's own folder, where its chat works", async () => {
      const [, engine] = engines[2]!;
      const own = join(dataDir, "workspaces", "chief");
      mkdirSync(own, { recursive: true, mode: 0o700 });
      writeFileSync(join(own, "plan.md"), "plan");
      const instance = await start(engine, `echo new > api.md; echo x > ${quoted(join(own, "plan.md"))}`);
      const { run, plans } = runner(engine, instance, { folder: () => own });
      if (isReal) {
        expect(await run(task(engine, { writes: ["api.md"] }))).toMatchObject({ ok: true });
        expect(await stored("api.md")).toBe("new\n");
        expect(readFileSync(join(own, "plan.md"), "utf8")).toBe("plan");
      } else await run(task(engine, { writes: ["api.md"] }));
      expect(plans.length).toBeGreaterThan(0);
      for (const plan of plans) expect(plan.mounts.filter((mount) => "source" in mount && mount.source === own && mount.kind !== "ro")).toEqual([]);
    }, 60_000);
  });
}

describe.skipIf(process.platform === "win32")("a task that changes files, without a box", () => {
  it("is not started", async () => {
    const [, engine] = engines[2]!;
    const instance = await start(engine, "true");
    const send = vi.spyOn(instance.adapter, "sendTurn");
    expect(await runner(engine, instance).run(task(engine))).toEqual({ ok: false, outcome: "refused", text: "Not started: This computer cannot keep a task to the files it may change." });
    expect(send).not.toHaveBeenCalled();
    expect(left()).toEqual([]);
  });
});

describe("an API endpoint", () => {
  const api = async (respond: boolean) => {
    const requests: string[] = [];
    let closed = 0;
    const server = createServer((request, response) => {
      if (request.method === "POST") { requests.push(request.url!); response.on("close", () => { closed += 1; }); if (!respond) return; }
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ data: [{ id: "llama" }] }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    disposals.push(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
    const instance = withTurnScope(await OpenAICompatDriver.create({ instanceId: "one", displayName: "API", environment: {}, enabled: true,
      config: OpenAICompatDriver.decodeConfig({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, key: "synthetic-fixture-key", model: "llama" }) }));
    disposals.push(() => instance.dispose());
    return { instance, requests, closed: () => closed };
  };
  const engine = { driverKind: "openai-compat", model: "llama", level: "full" } as Engine;
  const openWriter = async () => ({ cwd: folder, folders: { limited: true, grants: [] } });

  it.each(["api", "../outside"])("is sent nothing for a task that changes files (%s)", async (path) => {
    const { instance, requests } = await api(true);
    const collect = vi.fn(workspaces.collect);
    const result = await runner(engine, instance, { workspaces: { ...workspaces, openWriter, collect } }).run(task(engine, { writes: [path] }));
    expect(result).toEqual({ ok: false, outcome: "refused", text: "Not started: its AI provider cannot be kept to the files that the task may use." });
    expect(requests).toEqual([]);
    expect(collect).not.toHaveBeenCalled();
  });

  it("is cut off when its task is cancelled", async () => {
    const { instance, requests, closed } = await api(false);
    const abort = new AbortController();
    const result = runner(engine, instance).run(task(engine, { access: "none", job: "research", writes: [], approvalMode: "ask" }), abort.signal);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    abort.abort();
    expect(await result).toMatchObject({ ok: false, text: "Stopped." });
    await vi.waitFor(() => expect(closed()).toBe(1));
  });
});
