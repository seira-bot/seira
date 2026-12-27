// Against the real server and the real `seira run` verb: which turns start a capture call is decided in server/index.ts.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlSeira } from "../scripts/control-seira.ts";
import type { WireBot } from "../shared/wire.ts";
import { CAPTURE_MARKER } from "./memory-capture.ts";

it("starts no capture call for a seira run --no-memory-upkeep job, and one for a normal turn in the same chat", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "seira-kept-out-"));
  const routes = join(scratch, "routes.json");
  const textLog = join(scratch, "text-prompts.jsonl");
  writeFileSync(routes, JSON.stringify({ [CAPTURE_MARKER]: "[]" }));
  const tools = join(scratch, "tools.json");
  const release = join(scratch, "release");
  writeFileSync(tools, JSON.stringify({ kayak: [{ name: "Bash", hold: "idle" }] }));
  const fixture = await launchVerificationServer({
    ...process.env, FAKE_CLAUDE_TEXT_ROUTES: routes, FAKE_CLAUDE_TEXT_LOG: textLog, FAKE_CLAUDE_TOOL_ROUTES: tools, FAKE_CLAUDE_RELEASE: release,
  });
  const { url } = fixture.info;
  const api = async <T>(path: string, method: string, body: unknown): Promise<T> => {
    const response = await fetch(url + path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    expect(response.ok, `${method} ${path}`).toBe(true);
    return response.json() as Promise<T>;
  };
  const captures = (): string[] => {
    let log = "";
    try { log = readFileSync(textLog, "utf8"); } catch { return []; }
    // SAFETY: the fake CLI appends exactly this shape, one object per line
    return log.split("\n").filter(Boolean).map((line) => (JSON.parse(line) as { prompt: string }).prompt).filter((prompt) => prompt.includes(CAPTURE_MARKER));
  };
  const newBot = async (name: string) => (await api<{ bot: WireBot }>("/api/bots", "POST", { name })).bot;
  const run = (bot: WireBot, text: string, ...options: string[]) =>
    runControlSeira(["run", "--bot", bot.id, "--task", bot.threadId, "--text", text, "--timeout", "30s", ...options, "--url", url]);
  try {
    await api("/api/config", "PUT", { memory: { captureQuietMs: 1_000 } });
    const scripted = await newBot("Scripted");
    const other = await newBot("Other");

    expect(await run(scripted, "The nightly report covers the harbour.", "--no-memory-upkeep")).toMatchObject({ ok: true, memoryUpkeep: false });
    // A later turn elsewhere is captured, so the quiet time of the job is over too.
    expect(await run(other, "I play the cello every Sunday morning.")).toMatchObject({ ok: true });
    await expect.poll(captures, { timeout: 30_000 }).toEqual([expect.stringContaining("cello")]);

    expect(await run(scripted, "I grow tomatoes on the balcony every summer.")).toMatchObject({ ok: true });
    await expect.poll(captures, { timeout: 30_000 }).toHaveLength(2);
    expect(captures()[1]).toContain("Person: I grow tomatoes on the balcony every summer.");

    // A job that joins a turn already running leaves that turn's own words to memory upkeep.
    await run(scripted, "I paddle a kayak on the river every weekend.", "--wait", "none");
    const joined = await run(scripted, "The second report covers the harbour.", "--no-memory-upkeep", "--wait", "none");
    expect(joined).toMatchObject({ steered: true, memoryUpkeep: false });
    writeFileSync(release, "");
    await expect.poll(captures, { timeout: 30_000 }).toHaveLength(3);
    expect(captures()[2]).toContain("Person: I paddle a kayak on the river every weekend.");
    expect(captures().join("\n")).not.toContain("report covers the harbour");
  } finally {
    await fixture.close();
    // A one-shot program that the server started can outlive it and still write its log here.
    rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 120_000);
