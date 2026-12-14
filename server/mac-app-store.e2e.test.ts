import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, openSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlSeira, verificationServerArgs, verificationServerEnvironment } from "../scripts/control-seira.ts";
import { STORE_INSTALL_REFUSAL } from "./mac-app-store.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { freePortBlock } from "./testing/ports.ts";

it("runs a Mac App Store bot locally and retains its answer after restart without an external CLI", async () => {
  const settings = { ...process.env, SEIRA_MAC_APP_STORE: "1" };
  const fixture = await launchVerificationServer(settings);
  const { dataDir, logPath } = fixture.info;
  const calls: Array<{ model: string; tools?: unknown }> = [];
  const reply = "The local bot retained this message.";
  const model = "fixture-model";
  const provider = createServer(async (req, res) => {
    if (req.headers.authorization !== "Bearer synthetic-fixture-key") {
      res.writeHead(401).end();
      return;
    }
    if (req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: model }] }));
      return;
    }
    if (req.url !== "/v1/chat/completions") {
      res.writeHead(404).end();
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    calls.push(request);
    if (request.stream) {
      const frame = { choices: [{ index: 0, delta: { content: reply }, finish_reason: "stop" }] };
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end("data: " + JSON.stringify(frame) + "\n\ndata: [DONE]\n\n");
    } else {
      const message = { role: "assistant", content: reply };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [{ message, finish_reason: "stop" }] }));
    }
  });
  let restarted: ChildProcess | undefined;
  let url = fixture.info.url;
  const api = async (method: string, path: string, body?: unknown, expected = 200) => {
    const response = await fetch(url + path, {
      method, headers: { origin: url, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const result = await response.json();
    expect(response.status, method + " " + path).toBe(expected);
    return result;
  };
  const control = (args: string[]) => runControlSeira([...args, "--url", url]);
  try {
    await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
    const address = provider.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture address.");
    expect(await api("GET", "/api/config")).toMatchObject({ macAppStore: true, features: { browser: false } });
    const fleet = await api("GET", "/api/instances") as { instances: { instanceId: string }[] };
    expect(fleet.instances.map(item => item.instanceId).sort()).toEqual(["openai", "openaiCompat", "openrouter"]);
    for (const path of [
      "/api/instances/opencodeGo/install", "/api/browser-engine/install", "/api/cli-test",
      "/api/instances/claude/claude-update", "/api/instances/chatgpt-accounts", "/api/mcp/servers",
    ]) {
      expect(await api("POST", path, {}, 403)).toEqual({ error: STORE_INSTALL_REFUSAL });
    }
    expect(await api("PATCH", "/api/instances/openaiCompat", { tools: true }, 403)).toEqual({ error: STORE_INSTALL_REFUSAL });
    await api("PATCH", "/api/config", {
      openaiCompat: { key: "synthetic-fixture-key", url: "http://127.0.0.1:" + address.port + "/v1", model },
    });
    await api("POST", "/api/instances/openaiCompat/refresh-models", {});
    const { bot } = await control(["new-bot", "--name", "Local API"]) as { bot: { id: string; activeTaskId: string } };
    const task = ["--bot", bot.id, "--task", bot.activeTaskId];
    await control(["set-model", "--bot", bot.id, "--instance", "openaiCompat", "--model", model]);
    await control(["send", ...task, "--text", "Reply to this message."]);
    expect(await control(["wait", ...task, "--timeout", "20"])).toMatchObject({ status: "settled" });
    const history = () => control(["messages", ...task, "--limit", "20"]);
    const saved = { messages: expect.arrayContaining([expect.objectContaining({ text: reply })]) };
    expect(await history()).toMatchObject(saved);
    expect(calls.some(call => call.model === model)).toBe(true);
    expect(calls.every(call => call.tools === undefined)).toBe(true);

    await waitForExit(fixture.child, { signal: "SIGTERM" });
    const port = await freePortBlock([0, 1]);
    const env = verificationServerEnvironment(settings, dataDir, port);
    const log = openSync(logPath, "a");
    try {
      restarted = spawn(process.execPath, verificationServerArgs(env), { cwd: join(import.meta.dirname, ".."), env, stdio: ["ignore", log, log] });
    } finally {
      closeSync(log);
    }
    url = "http://127.0.0.1:" + port;
    await expect.poll(async () => {
      try { return (await fetch(url + "/api/health")).ok; } catch { return false; }
    }, { timeout: hostTimeout(30_000), interval: 100 }).toBe(true);
    expect(await api("GET", "/api/config")).toMatchObject({ macAppStore: true, openaiCompat: { configured: true } });
    expect(await history()).toMatchObject(saved);
    expect(existsSync(fixture.fixtureDumpPath)).toBe(false);
    expect(existsSync(join(dataDir, "providers", "free-engine.json"))).toBe(false);
  } finally {
    await waitForExit(restarted, { signal: "SIGTERM" });
    await fixture.close();
    provider.closeAllConnections();
    await new Promise<void>(resolve => provider.close(() => resolve()));
  }
}, hostTimeout(90_000));
