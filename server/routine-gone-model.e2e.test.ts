// A routine whose model is gone from its engine, with the server and the ACP stand-in as OpenCode.
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

import { launchVerificationServer, runControlSeira, verificationServerEnvironment } from "../scripts/control-seira.ts";
import { waitForExit } from "./testing/cleanup.ts";

interface Run { id: string; status: string; error?: string }

it("fails each run of it, and never moves one to another model", async () => {
  const fixture = await launchVerificationServer(), { dataDir, url, logPath } = fixture.info;
  const models = join(dataDir, "models.txt"), dump = join(dataDir, "acp-dump.json");
  let server: ChildProcess = fixture.child;
  const api = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const response = await fetch(url + path, { method, headers: { "content-type": "application/json", origin: url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30_000) });
    const text = await response.text();
    expect(response.ok, `${method} ${path}: ${text}`).toBe(true);
    return JSON.parse(text) as T;
  };
  /** Starts the server again with an engine that knows these models. */
  const restart = async (known: string) => {
    await waitForExit(server, { signal: "SIGTERM" });
    writeFileSync(models, known);
    const log = openSync(logPath, "a", 0o600);
    server = spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("./index.ts", import.meta.url))], {
      cwd: fileURLToPath(new URL("..", import.meta.url)), env: verificationServerEnvironment({}, dataDir, Number(new URL(url).port)), stdio: ["ignore", log, log],
    });
    closeSync(log);
    await expect.poll(() => fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1_000) }).then(({ ok }) => ok, () => false), { timeout: 30_000 }).toBe(true);
  };
  /** The model of each prompt that the engine got. */
  const prompted = () => existsSync(`${dump}.prompts.jsonl`) ? readFileSync(`${dump}.prompts.jsonl`, "utf8").trim().split("\n").map((line) => (JSON.parse(line) as { model: string }).model) : [];
  try {
    const configPath = join(dataDir, "config.json"), config = JSON.parse(readFileSync(configPath, "utf8")) as { instances: Record<string, object> };
    config.instances.opencodeGo = { driver: "opencodeGo", config: { cli: fileURLToPath(new URL("./testing/fake-acp-cli.ts", import.meta.url)) },
      environment: { FAKE_ACP_MODELS_FILE: models, FAKE_ACP_DUMP: dump } };
    writeFileSync(configPath, JSON.stringify(config));
    await restart("fixture/kept,fixture/gone");
    const { bot } = await runControlSeira(["new-bot", "--name", "Sweeper", "--url", url]) as { bot: { id: string } };
    const { routine } = await api<{ routine: { id: string } }>("POST", "/api/routines", { name: "Sweep", prompt: "Sweep the inbox", botId: bot.id,
      schedule: { type: "daily", time: "09:00", weekdays: [1] }, modelSelection: { instanceId: "opencodeGo", model: "fixture/gone" } });
    const run = async (): Promise<Run> => {
      const { id } = (await api<{ run: Run }>("POST", `/api/routines/${routine.id}/run`)).run;
      const now = async () => (await api<{ runs: Run[] }>("GET", "/api/routines")).runs.find((one) => one.id === id)!;
      await expect.poll(async () => (await now()).status, { timeout: 60_000 }).toMatch(/^(?:completed|failed)$/u);
      return now();
    };
    expect((await run()).status).toBe("completed");
    expect(prompted()).toEqual(["fixture/gone"]);

    // Seira's own list still has the model for the first of these runs, and no longer for the next.
    await restart("fixture/kept");
    for (let runs = 0; runs < 2; runs += 1) expect(await run()).toMatchObject({ status: "failed", error: expect.stringContaining("does not offer fixture/gone") });
    expect(prompted()).toEqual(["fixture/gone"]);
  } finally {
    await waitForExit(server, { signal: "SIGTERM" });
    await fixture.close();
  }
}, 240_000);
