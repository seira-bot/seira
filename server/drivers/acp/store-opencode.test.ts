import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Worker, WorkerOptions } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderInstance, RuntimeEvent, SendTurnInput } from "../../contracts.ts";
import { STORE_OPENCODE_URL, storeInstances, storeOpenCodePath } from "../../mac-app-store.ts";
import { MODEL_CONSENT_REQUIRED, modelConsentStatus, setModelConsent } from "../../model-consent.ts";
import { storeOpenCodeDriver } from "./store-opencode.ts";

const sandbox = vi.hoisted(() => ({ directory: "", workers: [] as { worker: Worker; data: Record<string, string> }[] }));
vi.mock("../../config.ts", () => ({ get DATA_DIR() { return sandbox.directory; } }));
vi.mock("node:worker_threads", async original => {
  const actual = await original<typeof import("node:worker_threads")>();
  return { ...actual, Worker: class extends actual.Worker {
    constructor(entry: string | URL, options: WorkerOptions) {
      super(entry, options);
      sandbox.workers.push({ worker: this, data: options.workerData });
    }
  } };
});

const model = "opencode/deepseek-v4.1-flash-free";
const alternative = "opencode/mimo-v2.6-flash-free";
const models = ["opencode/big-pickle", "opencode-go/paid", "other/test-free", "opencode/nemotron-3.5-lightning-free",
  "opencode/paid", "opencode/../test-free", alternative, model].map(id => ({ id, name: id }));
const input = { instanceId: "opencodeGo", displayName: "OpenCode", environment: { OPENCODE_API_KEY: "fixture" }, config: null, enabled: true };
const grant = () => setModelConsent(input.instanceId, STORE_OPENCODE_URL);
const turn = { threadId: "test", model, text: "Please say hello." };
let instance: ProviderInstance;

beforeEach(async () => {
  sandbox.directory = mkdtempSync(join(tmpdir(), "seira-opencode-"));
  const resources = join(sandbox.directory, "Contents", "Resources");
  const worker = join(resources, "ai", "opencode.mjs");
  mkdirSync(join(resources, "ai"), { recursive: true });
  writeFileSync(worker, `
    import assert from "node:assert/strict";
    import { writeFileSync } from "node:fs";
    import { join } from "node:path";
    import { parentPort, workerData } from "node:worker_threads";
    const { mode, home, model, prompt } = workerData;
    assert.deepEqual(process.execArgv, []);
    assert.equal(process.env.HOME, home);
    assert.equal(process.env.TMPDIR, home);
    assert.equal(process.env.PATH, "");
    assert.equal(process.env.OPENCODE_API_KEY, undefined);
    for (const key of ["AUTOUPDATE", "MODELS_FETCH", "PROJECT_CONFIG", "DEFAULT_PLUGINS", "LSP_DOWNLOAD", "EXTERNAL_SKILLS"]) {
      assert.equal(process.env["OPENCODE_DISABLE_" + key], "1");
    }
    writeFileSync(join(home, "state"), "fixture");
    const reply = () => parentPort.postMessage({ model, text: "Hello." });
    if (mode === "check") parentPort.postMessage({ models: ${JSON.stringify(models)} });
    else if (prompt === "hold") parentPort.once("message", reply);
    else if (prompt === "exit") parentPort.close();
    else if (prompt === "crash") throw new Error("private details");
    else if (prompt === "wrong") parentPort.postMessage({ model: "opencode/paid", text: "private details" });
    else if (prompt === "limit" || prompt === "model") parentPort.postMessage({ error: prompt });
    else reply();
  `);
  vi.stubEnv("SEIRA_MAC_APP_STORE", "1");
  vi.stubEnv("SEIRA_DESKTOP_PARENT", "1");
  vi.stubEnv("SEIRA_RESOURCES_PATH", resources);
  vi.stubEnv("SEIRA_MAS_OPENCODE_PATH", worker);
  vi.stubEnv("OPENCODE_API_KEY", "parent-fixture");
  instance = await storeOpenCodeDriver.create(input);
});

afterEach(async () => {
  try {
    for (const { worker } of sandbox.workers) expect(worker.threadId).toBe(-1);
    expect(readdirSync(sandbox.directory).filter(name => name.startsWith("opencode-"))).toEqual([]);
  } finally {
    await instance.dispose();
    sandbox.workers.length = 0;
    vi.unstubAllEnvs();
    rmSync(sandbox.directory, { recursive: true, force: true });
  }
});

async function chat(overrides: Partial<SendTurnInput>) {
  grant();
  const events: RuntimeEvent[] = [];
  const done = new Promise<void>(resolve => instance.adapter.onEvent(event => {
    events.push(event);
    if (event.type === "turn.completed") resolve();
  }));
  const { turnId } = await instance.adapter.sendTurn({ ...turn, ...overrides });
  return { events, done, turnId };
}

describe("bundled OpenCode", () => {
  it("accepts only the bundled worker and ignores credentials and CLI overrides", () => {
    expect(storeOpenCodePath()).toBe(join(sandbox.directory, "Contents", "Resources", "ai", "opencode.mjs"));
    const configs = storeInstances({
      opencodeGo: { driver: "opencodeGo", config: { cli: "other" }, environment: input.environment },
      second: { driver: "opencodeGo" },
    });
    expect(configs).toEqual({ opencodeGo: { driver: "opencodeGo", displayName: "OpenCode" } });
    grant();
    expect(modelConsentStatus(configs)).toEqual({ opencodeGo: STORE_OPENCODE_URL });
    vi.stubEnv("SEIRA_MAS_OPENCODE_PATH", join(sandbox.directory, "opencode.mjs"));
    expect(storeOpenCodePath()).toBeUndefined();
  });

  it("requires consent for discovery and each turn and lists only eligible free models", async () => {
    setModelConsent("openai", STORE_OPENCODE_URL);
    expect(await instance.snapshot()).toEqual({ state: "unavailable", reason: MODEL_CONSENT_REQUIRED });
    await expect(instance.adapter.sendTurn(turn)).rejects.toThrow(MODEL_CONSENT_REQUIRED);
    expect(sandbox.workers).toHaveLength(0);
    grant();
    expect(await instance.snapshot()).toMatchObject({ state: "available", freeFallback: true });
    expect(instance.models.default).toBe(model);
    expect(instance.models.options.map(option => option.id)).toEqual([alternative, model]);
    for (const id of ["opencode/paid", "opencode/unknown-free"]) {
      await expect(instance.adapter.sendTurn({ ...turn, model: id })).rejects.toThrow("free OpenCode model");
    }
    setModelConsent(input.instanceId, null);
    expect(instance.models.options).toEqual([]);
    await expect(instance.adapter.sendTurn(turn)).rejects.toThrow(MODEL_CONSENT_REQUIRED);
    expect(sandbox.workers).toHaveLength(1);
  });

  it("uses separate homes and passes only the selected model and prompt to chat", async () => {
    const { events, done } = await chat({
      system: "Be brief.", transcript: [{ role: "user", text: "Hi" }, { role: "assistant", text: "Hi!" }],
      model: alternative, integrations: { composio: { command: "other", args: [], env: input.environment } },
    });
    await done;
    const [check, request] = sandbox.workers.map(({ data }) => data);
    expect(check).toEqual({ mode: "check", home: expect.any(String) });
    expect(request).toEqual({ mode: "chat", home: expect.any(String), model: alternative,
      prompt: "Be brief.\n\nuser: Hi\n\nassistant: Hi!\n\nPlease say hello." });
    expect(request.home).not.toBe(check.home);
    expect(events).toContainEqual(expect.objectContaining({ type: "item.completed", text: "Hello." }));
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
  });

  it.each(["interrupt", "revoke"])("discards an outstanding answer on %s", async action => {
    const { turnId, events, done } = await chat({ text: "hold" });
    const { worker } = sandbox.workers[1];
    expect(instance.adapter.hasSession(turn.threadId)).toBe(true);
    if (action === "interrupt") await instance.adapter.interruptTurn(turn.threadId, turnId);
    else {
      setModelConsent(input.instanceId, null);
      worker.postMessage("reply");
    }
    await done;
    expect(instance.adapter.hasSession(turn.threadId)).toBe(false);
    expect(events.some(event => event.type === "item.completed" || event.type === "content.delta")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: false, stopReason: action === "interrupt" ? "interrupted" : "error" });
    if (action === "revoke") expect(events).toContainEqual(expect.objectContaining({ type: "runtime.error", message: MODEL_CONSENT_REQUIRED }));
  });

  it.each(["limit", "model", "wrong", "crash", "exit"])("reports a safe error for %s", async text => {
    const { events, done } = await chat({ text });
    await done;
    const message = text === "limit" ? /free usage limit/ : text === "model" ? /free OpenCode model/ : /could not answer/;
    expect(events).toContainEqual(expect.objectContaining({ type: "runtime.error", terminal: true, message: expect.stringMatching(message) }));
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: false, stopReason: "error" });
    expect(JSON.stringify(events)).not.toContain("private details");
  });
});
