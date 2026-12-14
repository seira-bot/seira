import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeEvent } from "../../contracts.ts";
import { STORE_OPENCODE_URL, storeInstances, storeOpenCodePath } from "../../mac-app-store.ts";
import { MODEL_CONSENT_REQUIRED, modelConsentStatus, setModelConsent } from "../../model-consent.ts";
import { storeOpenCodeDriver, storeOpenCodeEnvironment } from "./store-opencode.ts";

const sandbox = vi.hoisted(() => ({ directory: "", spawn: vi.fn() }));
vi.mock("../../config.ts", () => ({ get DATA_DIR() { return sandbox.directory; } }));
vi.mock("../../procs.ts", () => ({ killCliTree: async () => true }));
vi.mock("node:child_process", async original => ({ ...await original<typeof import("node:child_process")>(), spawn: sandbox.spawn }));

const model = "opencode/deepseek-v4.1-flash-free";
const alternative = "opencode/mimo-v2.6-flash-free";
const input = { instanceId: "opencodeGo", displayName: "OpenCode", environment: { OPENCODE_API_KEY: "fixture" }, config: null, enabled: true };
const make = () => storeOpenCodeDriver.create(input);
const grant = () => setModelConsent(input.instanceId, STORE_OPENCODE_URL);
const turn = { threadId: "test", model, text: "Please say hello." };

function acp(mode: "ok" | "limit" | "wrong" | "tool") {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  sandbox.spawn.mockImplementation(() => {
    const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
    const send = (message: unknown) => stdout.write(JSON.stringify(message) + "\n");
    const models = (currentValue: string) => ({ configOptions: [{
      id: "model", type: "select", currentValue,
      options: ["opencode/big-pickle", "opencode-go/paid", "other/test-free", "opencode/nemotron-3.5-lightning-free",
        "opencode/paid", alternative, model].map(value => ({ value, name: value })),
    }] });
    stdin.on("data", chunk => {
      const { id, method, params } = JSON.parse(String(chunk));
      calls.push({ method, params });
      if (method === "initialize") send({ id, result: {} });
      if (method === "session/new") send({ id, result: { sessionId: "session", ...models("opencode/big-pickle") } });
      if (method === "session/set_config_option") send({ id, result: models(mode === "wrong" ? "opencode/paid" : params.value) });
      if (method === "session/prompt") {
        if (mode === "limit") return send({ id, error: { code: -32603, message: "provider.free-limit: visit https://example.test/upgrade" } });
        const update = mode === "tool" ? { sessionUpdate: "tool_call" } : { sessionUpdate: "agent_message_chunk", content: { text: "Hello." } };
        send({ method: "session/update", params: { sessionId: "session", update } });
        send({ id, result: { stopReason: "end_turn" } });
      }
    });
    return Object.assign(new EventEmitter(), { stdin, stdout, stderr });
  });
  return calls;
}

beforeEach(() => {
  sandbox.directory = mkdtempSync(join(tmpdir(), "seira-opencode-"));
  vi.stubEnv("SEIRA_MAC_APP_STORE", "1");
  vi.stubEnv("SEIRA_DESKTOP_PARENT", "0");
  vi.stubEnv("SEIRA_MAS_OPENCODE_PATH", process.execPath);
});

afterEach(() => {
  vi.unstubAllEnvs();
  sandbox.spawn.mockReset();
  rmSync(sandbox.directory, { recursive: true, force: true });
});

describe("bundled OpenCode", () => {
  it("only accepts the desktop helper and ignores workspace credentials and CLI overrides", () => {
    const resources = join(sandbox.directory, "Contents", "Resources");
    const helper = join(sandbox.directory, "Contents", "Helpers", "opencode");
    vi.stubEnv("SEIRA_DESKTOP_PARENT", "1");
    vi.stubEnv("SEIRA_RESOURCES_PATH", resources);
    expect(storeOpenCodePath()).toBeUndefined();
    vi.stubEnv("SEIRA_MAS_OPENCODE_PATH", helper);
    expect(storeOpenCodePath()).toBe(helper);
    const configs = storeInstances({
      opencodeGo: { driver: "opencodeGo", config: { cli: "other" }, environment: input.environment },
      second: { driver: "opencodeGo" },
    });
    expect(configs).toEqual({ opencodeGo: { driver: "opencodeGo", displayName: "OpenCode" } });
    grant();
    expect(modelConsentStatus(configs)).toEqual({ opencodeGo: STORE_OPENCODE_URL });
    vi.stubEnv("SEIRA_MAC_APP_STORE", "0");
    expect(storeOpenCodePath()).toBeUndefined();
  });

  it("keeps the CLI home empty and denies tools and downloads", () => {
    const env = storeOpenCodeEnvironment(sandbox.directory);
    expect(env).toMatchObject({ HOME: sandbox.directory, PATH: "", OPENCODE_DISABLE_AUTOUPDATE: "1",
      OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DISABLE_PROJECT_CONFIG: "1", OPENCODE_DISABLE_DEFAULT_PLUGINS: "1" });
    expect(env.OPENCODE_API_KEY).toBeUndefined();
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT)).toMatchObject({ enabled_providers: ["opencode"], mcp: {}, plugin: [],
      permission: { "*": "deny", read: "deny", edit: "deny", bash: "deny", webfetch: "deny", websearch: "deny" } });
  });

  it("checks consent before discovery and each turn, even after a successful probe", async () => {
    const calls = acp("ok");
    const instance = await make();
    setModelConsent("openai", STORE_OPENCODE_URL);
    expect(await instance.snapshot()).toEqual({ state: "unavailable", reason: MODEL_CONSENT_REQUIRED });
    await expect(instance.adapter.sendTurn(turn)).rejects.toThrow(MODEL_CONSENT_REQUIRED);
    expect(sandbox.spawn).not.toHaveBeenCalled();
    grant();
    expect(await instance.snapshot()).toMatchObject({ state: "available", freeFallback: true });
    expect(instance.models.default).toBe(model);
    expect(instance.models.options.map(option => option.id)).toEqual([alternative, model]);
    expect(calls.map(call => call.method)).toEqual(["initialize", "session/new"]);
    await expect(instance.adapter.sendTurn({ ...turn, model: "opencode/paid" })).rejects.toThrow("free OpenCode model");
    await expect(instance.adapter.sendTurn({ ...turn, model: "opencode/unknown-free" })).rejects.toThrow("free OpenCode model");
    setModelConsent(input.instanceId, null);
    expect(instance.models.options).toEqual([]);
    await expect(instance.adapter.sendTurn(turn)).rejects.toThrow(MODEL_CONSENT_REQUIRED);
    expect(sandbox.spawn).toHaveBeenCalledTimes(1);
    await instance.dispose();
  });

  it.each(["ok", "wrong", "limit", "tool"] as const)("runs one confined ACP session per turn (%s)", async mode => {
    const calls = acp(mode);
    grant();
    const instance = await make();
    const events: RuntimeEvent[] = [];
    const completed = new Promise<void>(resolve => instance.adapter.onEvent(event => {
      events.push(event);
      if (event.type === "turn.completed") resolve();
    }));
    await instance.adapter.sendTurn(turn);
    await completed;
    expect(sandbox.spawn).toHaveBeenCalledTimes(2);
    for (const [command, args, options] of sandbox.spawn.mock.calls) {
      expect(command).toBe(process.execPath);
      expect(args).toEqual(["acp"]);
      expect(options.shell).toBe(false);
      expect(options.env.OPENCODE_API_KEY).toBeUndefined();
      expect(existsSync(options.env.HOME)).toBe(false);
    }
    expect(calls.find(call => call.method === "session/new")?.params.mcpServers).toEqual([]);
    expect(calls.filter(call => call.method === "session/prompt")).toHaveLength(mode === "wrong" ? 0 : 1);
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: mode === "ok" });
    if (mode === "ok") expect(events).toContainEqual(expect.objectContaining({ type: "item.completed", text: "Hello." }));
    if (mode === "limit") expect(JSON.stringify(events)).toContain("free usage limit");
    expect(JSON.stringify(events)).not.toContain("https://example.test");
    await instance.dispose();
  });
});
