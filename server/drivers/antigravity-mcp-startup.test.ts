import { randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { ensureDirs } from "../config.ts";
import * as procs from "../procs.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { SHORT_DISCOVERY_DEADLINE, startFakeHttpMcp } from "../testing/fake-http-mcp-server.ts";
import { recordEvents } from "../testing/events.ts";
import { antigravityTokenPath } from "./antigravity-acp.ts";
import { AntigravityDriver } from "./antigravity.ts";

const fakeAcp = fileURLToPath(new URL("../testing/fake-acp-cli.ts", import.meta.url));
const selected = ["browser", "denied", "healthy"];
const remaining = ["browser", "healthy"];

async function fixture({ emptyResume = false, lazy = false, scoped = false, silentTools = false } = {}) {
  const required: Record<string, string> = { "x-test": "missing" };
  const options = { requireHeaders: required, silentTools };
  if (silentTools) delete required["x-test"];
  const denied = lazy ? await startFakeHttpMcp(options) : undefined;
  const healthy = lazy ? await startFakeHttpMcp() : undefined;
  onTestFinished(async () => {
    await denied?.close();
    await healthy?.close();
  });
  ensureDirs();
  const cwd = mkdtempSync(join(tmpdir(), "antigravity-mcp-"));
  const executable = join(cwd, "fake-antigravity.ts");
  const harness = join(cwd, process.platform === "win32" ? "localharness_external.exe" : "localharness_external");
  for (const path of [executable, harness]) {
    copyFileSync(fakeAcp, path);
    if (process.platform !== "win32") chmodSync(path, 0o700);
  }
  const instanceId = randomUUID();
  const token = antigravityTokenPath(instanceId);
  mkdirSync(dirname(token), { recursive: true });
  writeFileSync(token, "{}", { mode: 0o600 });
  const instance = await AntigravityDriver.create({
    instanceId, enabled: true, displayName: "Antigravity",
    config: { cli: executable, fullAuto: false },
    environment: {
      ...(lazy ? { FAKE_ACP_MODE: "mcp-tools" } : {}),
      FAKE_ACP_AUTH_METHOD: "oauth-personal",
      FAKE_ACP_MODELS: "gemini-3.8-flash",
      FAKE_ACP_MODES: "default,yolo",
    },
  });
  const recorder = recordEvents(instance.adapter);
  onTestFinished(async () => {
    recorder.stop();
    vi.restoreAllMocks();
    await instance.dispose();
    await removeTempDir(cwd);
  });
  await instance.startupModelRefresh;

  const setups: Array<{ method: string; sessionId?: string; names: string[] }> = [];
  const prompts: unknown[] = [];
  const spawn = procs.spawnCli;
  vi.spyOn(procs, "spawnCli").mockImplementation((...args) => {
    const child = spawn(...args);
    const write = child.stdin.write.bind(child.stdin);
    vi.spyOn(child.stdin, "write").mockImplementation((...writeArgs) => {
      const frame = JSON.parse(String(writeArgs[0]));
      const { id, method, params } = frame;
      if (method === "session/new" || method === "session/resume" || method === "session/load") {
        const names = params.mcpServers.map((server: { name: string }) => server.name);
        setups.push({ method, sessionId: params.sessionId, names });
        if (options.silentTools) {
          const stalled = params.mcpServers.find((server: { name: string }) => server.name === "denied");
          stalled.args.unshift(...SHORT_DISCOVERY_DEADLINE);
          writeArgs[0] = JSON.stringify(frame) + "\n";
        }
        if (emptyResume && method === "session/resume" && setups.length === 2) {
          const reply = { jsonrpc: "2.0", id, result: null };
          queueMicrotask(() => child.stdout.emit("data", Buffer.from(JSON.stringify(reply) + "\n")));
          return true;
        }
        if (!lazy && setups.length === 1 && names.includes("denied")) {
          const message = `The MCP server 'denied' failed to initialize: calling "initialize": This MCP server refused the request (HTTP 403).`;
          const reply = { jsonrpc: "2.0", id, error: { code: -32603, message } };
          queueMicrotask(() => child.stdout.emit("data", Buffer.from(JSON.stringify(reply) + "\n")));
          return true;
        }
      }
      if (method === "session/prompt") prompts.push(params);
      return write(...writeArgs);
    });
    return child;
  });

  const integrations = {
    ...(!lazy ? { browser: { command: "browser-proxy", args: [], env: {} } } : {}),
    custom: {
      denied: { type: "http" as const, url: denied?.url ?? "https://denied.example/mcp", headers: {} },
      healthy: { type: "http" as const, url: healthy?.url ?? "https://healthy.example/mcp", headers: {} },
    },
  };
  const run = async (resumeCursor?: string, approvalMode: "full" | "ask" | "edits" = "full") => {
    const { turnId } = await instance.adapter.sendTurn({
      ...(scoped ? { toolScope: { allow: ["native:*", "mcp:denied:read_notes", "mcp:healthy:read_notes"] } } : {}),
      threadId: "thread", text: "Continue", resumeCursor, recoveryText: emptyResume ? "earlier messages" : undefined, approvalMode, cwd, integrations, model: "gemini-3.8-flash",
    });
    const done = await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    const events = recorder.events.filter((event) => event.turnId === turnId);
    return { done, events, started: events.filter((event) => event.type === "session.started") };
  };
  const markers = () => readdirSync(dirname(dirname(token))).filter((entry) => entry.startsWith("seira-mcp-"));
  return {
    run, setups, prompts, denied, healthy, markers, profile: dirname(dirname(token)),
    recover: () => { delete required["x-test"]; options.silentTools = false; },
    refuse: () => { required["x-test"] = "missing"; },
    close: () => instance.adapter.stopAll(),
  };
}

describe("Antigravity MCP startup", () => {
  it.each([undefined, "existing-session"])("omits only the failed server for one turn with cursor %s", async (cursor) => {
    const { run, setups, prompts, profile } = await fixture();
    const first = await run(cursor);
    expect(vi.mocked(procs.spawnCli).mock.calls[0]![2].box, "a limited bot's box has the profile of the turn").toMatchObject({ instanceHome: profile });
    const method = cursor ? "session/resume" : "session/new";
    const sessionId = cursor ?? "fake-acp-session";
    expect(first.done).toMatchObject({ ok: true });
    expect(setups).toEqual([
      { method, sessionId: cursor, names: selected },
      { method, sessionId: cursor, names: remaining },
    ]);
    expect(first.started).toMatchObject([{ sessionId, mcpFailed: ["denied"] }]);
    expect(first.started[0]?.rebuilt).not.toBe(true);
    expect(prompts).toEqual([{ sessionId, prompt: [{ type: "text", text: "Continue" }] }]);

    const next = await run(sessionId);
    expect(next.done).toMatchObject({ ok: true });
    expect(setups.slice(2)).toEqual([{ method: "session/resume", sessionId, names: selected }]);
    expect(next.started).toMatchObject([{ sessionId }]);
    expect(next.started[0]?.mcpFailed ?? []).toEqual([]);
    expect(prompts).toHaveLength(2);
  });

  it.each([
    { scoped: false, silentTools: false },
    { scoped: true, silentTools: false },
    { scoped: false, silentTools: true },
  ])("keeps other tools during the prompt (scoped $scoped, silent $silentTools)", async ({ scoped, silentTools }) => {
    const { run, prompts, setups, denied, healthy, markers, recover, close } = await fixture({ lazy: true, scoped, silentTools });
    const first = await run();
    expect(first.done).toMatchObject({ ok: true });
    expect(first.events).toContainEqual(expect.objectContaining({
      type: "item.completed", itemType: "assistant_text", text: expect.stringContaining("healthy: read_notes"),
    }));
    expect(first.events.filter((event) => event.type === "runtime.notice")).toMatchObject([{ message: expect.stringContaining("denied") }]);
    expect(JSON.stringify(first.events)).not.toMatch(/HTTP 403|failed:|seira-mcp-/);
    if (silentTools) expect(denied?.initializes).toHaveLength(1);
    expect(healthy?.toolsLists).toBe(1);
    expect(denied?.toolsLists).toBe(0);
    expect(denied?.calls).toEqual([]);
    expect(prompts).toHaveLength(1);
    expect(markers()).toEqual([]);

    recover();
    const second = await run("fake-acp-session");
    expect(second.done).toMatchObject({ ok: true });
    expect(second.events.some((event) => event.type === "runtime.notice")).toBe(false);
    expect(denied?.toolsLists).toBe(1);
    expect(setups.map((setup) => setup.method)).toEqual(["session/new", "session/resume"]);
    expect(prompts).toHaveLength(2);
    await close();
    expect(markers()).toEqual([]);
  });

  it("detects a new refusal on a pooled session and reconnects on the next message", async () => {
    const { run, prompts, setups, denied, markers, refuse, recover, close } = await fixture({ lazy: true });
    recover();
    expect((await run()).done).toMatchObject({ ok: true });
    expect(denied?.toolsLists).toBe(1);
    refuse();
    const next = await run("fake-acp-session");
    expect(next.done).toMatchObject({ ok: true });
    expect(setups).toHaveLength(1);
    expect(next.events.filter((event) => event.type === "runtime.notice")).toMatchObject([{ message: expect.stringContaining("denied") }]);
    expect(markers()).toEqual([]);
    recover();
    expect((await run("fake-acp-session")).done).toMatchObject({ ok: true });
    expect(setups.map((setup) => setup.method)).toEqual(["session/new", "session/resume"]);
    expect(denied?.toolsLists).toBe(2);
    expect(prompts).toHaveLength(3);
    await close();
    expect(markers()).toEqual([]);
  });

  it("does not replay history when the resume retry returns no session", async () => {
    const { run, setups, prompts } = await fixture({ emptyResume: true });
    expect((await run("existing-session")).done).toMatchObject({ ok: false });
    expect(setups.map(({ method }) => method)).toEqual(["session/resume", "session/resume"]);
    expect(prompts).toEqual([]);
  });

  it.each(["ask", "edits"] as const)("keeps the %s permission check after retry", async (level) => {
    const { run, setups, prompts } = await fixture();
    const { done, events } = await run(undefined, level);
    expect(setups.map((setup) => setup.names)).toEqual([selected, remaining]);
    expect(done).toMatchObject({ ok: false });
    expect(events).toContainEqual(expect.objectContaining({
      type: "runtime.error", message: expect.stringContaining("cannot confirm that it will ask"),
    }));
    expect(prompts).toEqual([]);
  });
});
