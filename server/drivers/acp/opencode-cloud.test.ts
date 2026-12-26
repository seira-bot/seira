import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { BOX_DENY_ENV } from "../../bot-box/boot.ts";
import { botBox, BoxRunner, BOX_EGRESS_PORT } from "../../bot-box/box.ts";
import type { BoxRequest } from "../../bot-box/plan.ts";
import type { ProviderInstance } from "../../contracts.ts";
import { engineInstallRoots } from "../../engine-roots.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { recordEvents, type EventRecorder } from "../../testing/events.ts";
import { forgetToolCountLimits } from "../../tool-count-limit.ts";
import { rebuiltSessionNotice } from "../../resume-recovery.ts";
import * as procs from "../../procs.ts";
import { createAcpDriver, type AcpSupport } from "./core.ts";
import { GrokAgentDriver } from "./grok.ts";
import { createOpenCodeDriver, resetOpenCodeModelCache } from "./opencode-go.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const FAKE_CLI = join(HERE, "..", "..", "testing", "fake-acp-cli.ts");
const FAKE_MCP = join(HERE, "..", "..", "testing", "fake-mcp-server.ts");

const fixtures: Array<{ scratch: string; instance: ProviderInstance; recorder: EventRecorder }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const entry of fixtures.splice(0)) {
    entry.recorder.stop();
    await entry.instance.dispose();
    await removeTempDir(entry.scratch);
  }
  resetOpenCodeModelCache();
  forgetToolCountLimits();
});

async function open(driver: ReturnType<typeof createOpenCodeDriver>, instanceId: string, environment: (scratch: string) => Record<string, string>) {
  const scratch = mkdtempSync(join(tmpdir(), "seira-opencode-cloud-"));
  const instance = await driver.create({
    instanceId, displayName: instanceId, enabled: true,
    config: { cli: FAKE_CLI, fullAuto: false, workspace: scratch },
    environment: { HOME: scratch, USERPROFILE: scratch, XDG_CONFIG_HOME: scratch, XDG_DATA_HOME: join(scratch, "data"), ...environment(scratch) },
  });
  const recorder = recordEvents(instance.adapter);
  fixtures.push({ scratch, instance, recorder });
  const run = async (threadId: string, input: Record<string, unknown> = {}) => {
    const { turnId } = await instance.adapter.sendTurn({ threadId, text: "hello", ...input });
    const done = await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    return { done, events: recorder.events.filter((event) => event.turnId === turnId) };
  };
  return { scratch, run };
}

describe("the keys saved for OpenCode inside the Cloud bot box", () => {
  const setup = {
    dataDir: "/data/.seira", home: "/data", codeRoots: ["/app"], engineRoots: engineInstallRoots("/data/.seira"),
    bridges: [{ name: "egress", port: BOX_EGRESS_PORT, socket: "/data/.seira/box/egress.sock" }],
  };
  const runner = new BoxRunner({ bwrap: "/usr/bin/bwrap", bridge: { socat: null, bridgeScript: "/app/box-bridge.js", node: "/usr/bin/node" }, setup, denyEnv: BOX_DENY_ENV });

  /** Each bot spawn's box request as production builds it; the box itself is skipped so the fake engine still runs. */
  const boxRequests = () => {
    const requests: BoxRequest[] = [];
    vi.spyOn(botBox, "wrap").mockImplementation((request) => { requests.push(request); return null; });
    return requests;
  };

  it("passes an unlisted provider key and the OpenCode key to OpenCode's box, and neither to another engine's", async () => {
    const requests = boxRequests();
    const savedForOpenCode = { NANO_GPT_API_KEY: "nano-secret", OPENCODE_API_KEY: "go-secret" };
    const opencode = await open(createOpenCodeDriver(async () => ({ default: "", options: [] })), "opencodeGo", () => savedForOpenCode);
    expect((await opencode.run("t-nano")).done).toMatchObject({ ok: true });
    const boxed = runner.wrap(requests.at(-1)!).env;
    expect(boxed).toMatchObject(savedForOpenCode);

    const riding = { NANO_GPT_API_KEY: process.env.NANO_GPT_API_KEY, OPENCODE_API_KEY: process.env.OPENCODE_API_KEY };
    Object.assign(process.env, savedForOpenCode);
    try {
      const grok = await open(GrokAgentDriver as unknown as ReturnType<typeof createOpenCodeDriver>, "grok", () => ({}));
      expect((await grok.run("t-grok")).done).toMatchObject({ ok: true });
      const other = runner.wrap(requests.at(-1)!);
      expect(other.env.NANO_GPT_API_KEY).toBeUndefined();
      expect(other.env.OPENCODE_API_KEY).toBeUndefined();
    } finally {
      for (const [name, value] of Object.entries(riding)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });

  it("leaves the OpenCode key raw, the form OpenCode reads, and names both keys among the unbrokered", async () => {
    const requests = boxRequests();
    await (await open(createOpenCodeDriver(async () => ({ default: "", options: [] })), "opencodeGo", () => ({
      NANO_GPT_API_KEY: "nano-secret", OPENCODE_API_KEY: "go-secret",
    }))).run("t-raw");
    const broker = { port: 18080, mintForProcess: () => ({ token: "seira_t0_token" }), revoke: () => {} };
    const brokered = new BoxRunner({ bwrap: "/usr/bin/bwrap", bridge: { socat: null, bridgeScript: "/app/box-bridge.js", node: "/usr/bin/node" }, setup, denyEnv: BOX_DENY_ENV, broker })
      .wrap(requests.at(-1)!);
    expect(brokered.env).toMatchObject({ OPENCODE_API_KEY: "go-secret", NANO_GPT_API_KEY: "nano-secret" });
    expect(brokered.unbrokered).toEqual(expect.arrayContaining(["OPENCODE_API_KEY", "NANO_GPT_API_KEY"]));
  });
});

describe("a model that takes a limited number of tools", () => {
  const toolsFile = (scratch: string, name: string, count: number) => {
    const file = join(scratch, `${name}.json`);
    writeFileSync(file, JSON.stringify(Array.from({ length: count }, (_, index) => ({ name: `${name}_${index}`, inputSchema: { type: "object", properties: {} } }))));
    return { command: process.execPath, args: ["--experimental-strip-types", FAKE_MCP], env: { FAKE_MCP_TOOLS_FILE: file } };
  };
  const prompts = (scratch: string) => readFileSync(join(scratch, "rpc.jsonl"), "utf8").trim().split("\n")
    .map((line) => (JSON.parse(line) as { method: string }).method).filter((method) => method.startsWith("session/prompt"));

  it("retries a refused turn once with every server's list trimmed to fit, then starts the next turn trimmed", async () => {
    const f = await open(createOpenCodeDriver(async () => ({ default: "", options: [] })), "opencodeGo", (scratch) => ({
      FAKE_ACP_MODELS: "opencode/beam-free", FAKE_ACP_TOOL_LIMIT: "30", FAKE_ACP_RPC_APPEND_FILE: join(scratch, "rpc.jsonl"),
      FAKE_ACP_SESSIONS_FILE: join(scratch, "sessions.json"),
    }));
    const custom = { big: toolsFile(f.scratch, "big", 40), small: toolsFile(f.scratch, "small", 10) };
    const first = await f.run("t-limit", { model: "opencode/beam-free", integrations: { custom } });
    expect(first.done).toMatchObject({ ok: true });
    expect(first.events.filter((event) => event.type === "turn.started")).toHaveLength(1);
    expect(first.events.some((event) => event.type === "runtime.error")).toBe(false);
    // 30 less OpenCode's own 24 leaves 6, three for each server.
    expect(first.events.find((event) => event.type === "item.completed")).toMatchObject({ text: "tools: big=3,small=3" });
    expect(prompts(f.scratch)).toEqual(["session/prompt", "session/prompt.tool-limit", "session/prompt"]);

    const next = await f.run("t-limit-2", { model: "opencode/beam-free", integrations: { custom } });
    expect(next.done).toMatchObject({ ok: true });
    expect(prompts(f.scratch)).toHaveLength(4);
  });

  it("says once that the conversation went on in a new session, also when the retry needs another one", async () => {
    const f = await open(createOpenCodeDriver(async () => ({ default: "", options: [] })), "opencodeGo", (scratch) => ({
      FAKE_ACP_MODELS: "opencode/beam-free", FAKE_ACP_TOOL_LIMIT: "30", FAKE_ACP_RPC_APPEND_FILE: join(scratch, "rpc.jsonl"), FAKE_ACP_LOAD_NULL: "1",
    }));
    const { done, events } = await f.run("t-rebuilt", {
      model: "opencode/beam-free", integrations: { custom: { big: toolsFile(f.scratch, "big", 40) } }, resumeCursor: "gone", recoveryText: "Earlier messages\nand then?",
    });
    expect(done).toMatchObject({ ok: true });
    expect(events.filter((event) => event.type === "session.started")).toMatchObject([{ rebuilt: true }, { rebuilt: true }]);
    expect(events.flatMap((event) => event.type === "runtime.notice" ? [event.message] : [])).toEqual([rebuiltSessionNotice("OpenCode")]);
  });

  /** An agent whose first turn is refused for its 40 tools, so that it is sent again. */
  const retrying = async (support: Partial<AcpSupport>) => {
    const driver = createAcpDriver({
      driverKind: "retryStopTest", displayName: "Retry Stop", models: { default: "m", options: [{ id: "m", label: "M" }] }, defaultCli: FAKE_CLI, nativeSource: "retry-stop.acp", loginNote: "never reached",
      spawnArgs: () => [], pickAuthMethod: () => null, authFailure: "continue", isAuthenticated: () => true, ...support,
    });
    const f = await open(driver as unknown as ReturnType<typeof createOpenCodeDriver>, "retry-stop", (scratch) => ({ FAKE_ACP_TOOL_LIMIT: "30", FAKE_ACP_RPC_APPEND_FILE: join(scratch, "rpc.jsonl") }));
    const run = (more: Record<string, unknown> = {}) => f.run("t-stop", { integrations: { custom: { big: toolsFile(f.scratch, "big", 40) } }, ...more });
    return { ...f, run, adapter: fixtures.at(-1)!.instance.adapter, recorder: fixtures.at(-1)!.recorder, spawned: vi.spyOn(procs, "spawnCli") };
  };
  /** A step that goes on at once the first time, and the second time once `goOn` is called. */
  const secondWaits = () => {
    let calls = 0, goOn!: () => void;
    const held = new Promise<void>((resolve) => { goOn = resolve; });
    return { step: async () => { if (++calls === 2) await held; }, reached: () => vi.waitFor(() => expect(calls).toBe(2), { timeout: 10_000 }), goOn };
  };

  it.each([
    ["endSession", "launch command"], ["interruptTurn", "launch command"], ["endSession", "admission"], ["interruptTurn", "admission"],
  ] as const)("starts no process when %s comes while the retry waits for its %s", async (way, at) => {
    const { step, reached, goOn } = secondWaits();
    const f = await retrying(at === "admission" ? { restartOnMcpChange: true } : { resolveCommand: async (_env, config) => { await step(); return { command: config.cli }; } });
    const run = f.run(at === "admission" ? { engineAdmission: step } : {});
    await reached();
    expect(f.adapter.hasSession("t-stop")).toBe(true);
    if (way === "endSession") expect(await f.adapter.endSession!("t-stop")).toBe(false);
    else await f.adapter.interruptTurn("t-stop");
    goOn();
    const { done, events } = await run;
    expect(done).toMatchObject({ ok: true, stopReason: "cancelled" });
    expect(events.filter((event) => event.type === "turn.completed" || event.type === "runtime.error")).toHaveLength(1);
    expect(await f.adapter.endSession!("t-stop")).toBe(true);
    expect(f.spawned).toHaveBeenCalledTimes(1);
    expect(prompts(f.scratch).filter((method) => method === "session/prompt")).toHaveLength(1);
  });

  describe.each(["auth_required", "setup_required", "rpc_error"] as const)("a retry that ends in %s", (reason) => {
    /** Only the second check fails, once `step` lets it. */
    const failing = (step: () => Promise<void>) => {
      let calls = 0;
      const second = async () => { const failed = ++calls === 2; await step(); return failed; };
      return retrying(reason === "auth_required" ? { requireAuthenticationBeforeSpawn: true, isAuthenticated: async () => !(await second()) }
        : reason === "setup_required" ? { resolveCommand: async (_env, config) => { if (await second()) throw new Error("Set it up."); return { command: config.cli }; } }
          : { applyTurnEnv: () => { if (++calls === 2) throw new Error("Broken."); } });
    };

    it("lets the listener of its end start the next turn at once", async () => {
      const f = await failing(async () => {});
      let next: Promise<unknown> | undefined;
      f.adapter.onEvent((event) => { if (event.type === "turn.completed") next ??= f.adapter.sendTurn({ threadId: "t-stop", text: "next" }); });
      expect((await f.run()).done).toMatchObject({ ok: false, stopReason: reason });
      const { turnId } = await next as { turnId: string };
      expect(await f.recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: true });
    });

    it.skipIf(reason === "rpc_error")("is cancelled when it was stopped before", async () => {
      const { step, reached, goOn } = secondWaits();
      const f = await failing(step);
      const run = f.run();
      await reached();
      await f.adapter.interruptTurn("t-stop");
      goOn();
      const { done, events } = await run;
      expect(done).toMatchObject({ ok: true, stopReason: "cancelled" });
      expect(events.some((event) => event.type === "runtime.error")).toBe(false);
    });
  });

  it("retries only once, then says in plain words what to turn off", async () => {
    const f = await open(createOpenCodeDriver(async () => ({ default: "", options: [] })), "opencodeGo", (scratch) => ({
      FAKE_ACP_MODELS: "opencode/beam-free", FAKE_ACP_RPC_FAILURE_FILE: join(scratch, "failure.json"), FAKE_ACP_RPC_APPEND_FILE: join(scratch, "rpc.jsonl"),
    }));
    writeFileSync(join(f.scratch, "failure.json"), JSON.stringify({
      code: -32603, message: "Internal error: Invalid value for 'tools': maximum number of items is 128.", data: { service: "session", errorName: "APIError" },
    }));
    const { done, events } = await f.run("t-limit-twice", { model: "opencode/beam-free" });
    expect(done).toMatchObject({ ok: false });
    expect(prompts(f.scratch)).toEqual(["session/prompt", "session/prompt.error", "session/prompt", "session/prompt.error"]);
    expect(events.filter((event) => event.type === "runtime.error")).toEqual([expect.objectContaining({
      message: expect.stringContaining("this model takes at most 128 tools and this bot offers more, even with its tool lists trimmed"),
    })]);
  });
});
