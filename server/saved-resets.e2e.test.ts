// A saved Codex reset, end to end against a real server and a fake Codex whose account is at its limit: the person's own
// use carries the stopped conversation on, bots use none until the owner allows it, and then two conversations that stop
// together share one, also when the refusal of one arrives after the reset.
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

import { launchVerificationServer, runControlSeira, verificationServerEnvironment } from "../scripts/control-seira.ts";
import { waitForExit } from "./testing/cleanup.ts";

const DAY = 86_400, codex = { instanceId: "codex", model: "gpt-fake-default" };
const line = (left: number) => `notice: 1 Codex reset used, ${left} left. Pepper is carrying on.`;

it("uses one saved reset, carries on what the limit stopped, and leaves bots none until the owner allows it", async () => {
  const fixture = await launchVerificationServer({});
  const { dataDir, url, logPath } = fixture.info;
  const resets = join(dataDir, "codex-resets.json"), usage = join(dataDir, "plan-usage.json");
  const seconds = Math.floor(Date.now() / 1000);
  const state = () => JSON.parse(readFileSync(resets, "utf8"));
  // Renamed into place: a fake Codex may read it at any moment.
  const setState = (next: unknown) => { writeFileSync(`${resets}.next`, JSON.stringify(next)); renameSync(`${resets}.next`, resets); };
  const credit = (id: string, expiresAt: number) => ({ id, resetType: "codexRateLimits", status: "available", grantedAt: seconds, expiresAt });
  const evidence: unknown[] = [];
  let server: ChildProcess | undefined;
  const api = async (method: string, path: string, body?: unknown): Promise<any> => {
    const response = await fetch(url + path, { method, headers: { "content-type": "application/json", origin: url }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(60_000) });
    const result = await response.json();
    expect(response.ok, `${method} ${path}: ${JSON.stringify(result)}`).toBe(true);
    evidence.push({ method, path, body, result: path.includes("messages") || path.includes("limit-resets") ? result : undefined });
    return result;
  };
  const messages = async (threadId: string): Promise<any[]> => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).messages;
  const notices = async (threadId: string) => (await messages(threadId)).flatMap((message) => /reset used|saved reset/.test(message.tool?.name ?? "") ? [message.tool.name] : []);
  const replies = async (threadId: string) => (await messages(threadId)).filter((message) => message.role === "bot" && message.text === "done from fake codex").map((message) => message.text);
  const stops = async (threadId: string) => (await messages(threadId)).filter((message) => message.tool?.name?.startsWith("error:")).length;
  try {
    await waitForExit(fixture.child, { signal: "SIGTERM" });
    const configPath = join(dataDir, "config.json"), config = JSON.parse(readFileSync(configPath, "utf8"));
    config.instances.codex = { driver: "codex", environment: { FAKE_CODEX_RESETS: resets }, config: { cli: fileURLToPath(new URL("./testing/fake-codex-app-server.ts", import.meta.url)) } };
    writeFileSync(configPath, JSON.stringify(config));
    setState({ usedPercent: 100, resetsAt: seconds + 3 * 3600, credits: [credit("later", seconds + 9 * DAY), credit("first", seconds + 5 * DAY)] });
    writeFileSync(usage, JSON.stringify({ providers: [] }));
    const log = openSync(logPath, "a", 0o600);
    server = spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("./index.ts", import.meta.url))], {
      cwd: fileURLToPath(new URL("..", import.meta.url)), stdio: ["ignore", log, log],
      env: { ...verificationServerEnvironment({}, dataDir, Number(new URL(url).port)), SEIRA_TEST_PLAN_USAGE_FILE: usage },
    });
    closeSync(log);
    await expect.poll(async () => { try { return (await fetch(url + "/api/health", { signal: AbortSignal.timeout(1_000) })).ok; } catch { return false; } }, { timeout: 30_000 }).toBe(true);
    await expect.poll(async () => (await api("GET", "/api/instances")).instances.find((instance: any) => instance.instanceId === "codex")?.models.options.some((option: any) => option.id === codex.model), { timeout: 30_000 }).toBe(true);
    const bot = async (name: string) => {
      const made = (await runControlSeira(["new-bot", "--name", name, "--url", url]) as any).bot;
      await api("PATCH", `/api/bots/${made.id}`, { modelSelection: codex });
      return { botId: made.id as string, threadId: made.activeTaskId as string };
    };
    const send = ({ botId, threadId }: { botId: string; threadId: string }) => runControlSeira(["send", "--bot", botId, "--task", threadId, "--text", "Plan the week", "--url", url]);
    const pepper = await bot("Pepper"), second = await bot("Pepper");

    expect((await api("GET", "/api/config")).savedCodexResets).toEqual({ enabled: false });
    await send(pepper);
    await expect.poll(() => stops(pepper.threadId), { timeout: 30_000 }).toBe(1);
    expect(state().calls).toBeUndefined();

    expect(await api("POST", "/api/limit-resets/use-saved", { engine: "codex", ...pepper })).toMatchObject({ outcome: "reset", left: 1, continued: true });
    await expect.poll(() => replies(pepper.threadId), { timeout: 30_000 }).toEqual(["done from fake codex"]);
    expect(await notices(pepper.threadId)).toEqual([line(1)]);
    expect(state().calls).toMatchObject([{ creditId: "first", outcome: "reset" }]);

    // A later limit, past the pause between two uses.
    const journal = join(dataDir, "codex-reset-uses.json"), past = JSON.parse(readFileSync(journal, "utf8"));
    writeFileSync(journal, JSON.stringify({ ...past, uses: past.uses.map((use: any) => ({ ...use, at: use.at - 3_600_000 })) }));
    setState({ ...state(), usedPercent: 100 });
    expect((await api("PUT", "/api/config", { savedCodexResets: { enabled: true, keep: 0 } })).savedCodexResets).toEqual({ enabled: true, keep: 0 });
    await Promise.all([send(pepper), send(second)]);
    await expect.poll(async () => [(await replies(pepper.threadId)).length, (await replies(second.threadId)).length], { timeout: 60_000 }).toEqual([2, 1]);
    expect(state().calls).toHaveLength(2);
    expect([...await notices(pepper.threadId), ...await notices(second.threadId)].filter((text) => text === line(0))).toHaveLength(1);

    // The second bot's turn met the limit before the reset, and its refusal arrives only after it.
    const again = JSON.parse(readFileSync(journal, "utf8")), gate = join(dataDir, "refusal-gate");
    writeFileSync(journal, JSON.stringify({ ...again, uses: again.uses.map((use: any) => ({ ...use, at: use.at - 3_600_000 })) }));
    setState({ ...state(), usedPercent: 100, credits: [credit("last", seconds + 9 * DAY)], refusalGate: gate });
    await send(second);
    await expect.poll(() => existsSync(`${gate}.waiting`), { timeout: 30_000 }).toBe(true);
    const { refusalGate: _held, ...open } = state();
    setState(open);
    await send(pepper);
    await expect.poll(async () => (await replies(pepper.threadId)).length, { timeout: 30_000 }).toBe(3);
    writeFileSync(gate, "");
    await expect.poll(async () => (await replies(second.threadId)).length, { timeout: 30_000 }).toBe(2);
    expect(state().calls).toHaveLength(3);

    const months = join(dataDir, "admin-activity");
    const rows = readdirSync(months).flatMap((file) => readFileSync(join(months, file), "utf8").trim().split("\n").map((row) => JSON.parse(row))).filter((row) => row.action === "engine.use-saved-reset");
    expect(rows.map((row) => row.after)).toEqual([{ left: 1, automatic: false }, { left: 0, automatic: true }, { left: 0, automatic: true }]);
    expect(readFileSync(logPath, "utf8")).not.toMatch(/idempotency|"first"|"later"/);
  } finally {
    writeFileSync(`${logPath}.saved-resets.json`, JSON.stringify(evidence, null, 2));
    await waitForExit(server, { signal: "SIGTERM" });
    await fixture.close();
    console.info(JSON.stringify({ logPath, fixtureRemoved: !existsSync(dataDir) }));
  }
}, 180_000);
