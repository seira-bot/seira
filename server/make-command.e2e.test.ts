// /document, /sheet and /whiteboard on a real server with the fake Claude CLI: one bot of a room takes the command, and
// one added to a running turn reaches the engine written out, not as a slash command.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

import { launchVerificationServer, runControlSeira } from "../scripts/control-seira.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { readJsonLines } from "./testing/json-lines.ts";

it("gives the command to one bot of a room, and writes it out for a bot that already works", async () => {
  const folder = mkdtempSync(join(tmpdir(), "seira-make-command-"));
  const prompts = join(folder, "prompts.jsonl"), steers = join(folder, "steers.jsonl"), calls = join(folder, "calls.json");
  const fixture = await launchVerificationServer({ ...process.env, FAKE_CLAUDE_PROMPTS: prompts, FAKE_CLAUDE_STEER_TEXTS: steers, FAKE_CLAUDE_TOOL_CALLS_FILE: calls });
  try {
    const api = async (method: string, path: string, body?: unknown) => {
      const response = await fetch(fixture.info.url + path, { method, headers: { "content-type": "application/json", origin: fixture.info.url },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: response.status, body: await response.json() as any };
    };
    const newBot = async (name: string) => ((await runControlSeira(["new-bot", "--name", name, "--url", fixture.info.url])) as { bot: { id: string; activeTaskId: string } }).bot;
    const seen = () => { try { return readJsonLines(prompts).map((line) => JSON.stringify(line)); } catch { return []; } };
    const [ada, max] = [await newBot("Ada"), await newBot("Max")];

    const room = (await api("POST", "/api/groups", { name: "Launch", memberIds: [ada.id, max.id], setup: { bulletin: "", defaultResponder: { kind: "everyone" } } })).body.group;
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "/document launch brief", threadId: room.activeTaskId })).status).toBe(202);
    await expect.poll(() => seen().filter((prompt) => prompt.includes("launch brief")).length, { timeout: hostTimeout(30_000) }).toBeGreaterThanOrEqual(2);
    expect(seen().filter((prompt) => prompt.includes("Create one document")), "one bot makes it").toHaveLength(1);

    writeFileSync(calls, JSON.stringify([{ name: "Bash", input: { command: "sleep 30" }, hold: true }]));
    const send = (text: string) => api("POST", `/api/bots/${ada.id}/messages`, { text, threadId: ada.activeTaskId });
    expect((await send("Watch CI")).status).toBe(202);
    await expect.poll(async () => JSON.stringify((await api("GET", `/api/threads/${ada.activeTaskId}/messages?limit=50`)).body.messages).includes("sleep 30"), { timeout: hostTimeout(20_000) }).toBe(true);
    rmSync(calls, { force: true });
    expect((await send("/sheet monthly budget")).body.steered).toBe(true);
    await expect.poll(() => { try { return readFileSync(steers, "utf8"); } catch { return ""; } }, { timeout: hostTimeout(10_000) }).toContain("Create one sheet");
    const rows = (await api("GET", `/api/threads/${ada.activeTaskId}/messages?limit=50`)).body.messages;
    expect(rows.filter((row: any) => row.role === "user").at(-1).text).toBe("/sheet monthly budget");
  } finally {
    await fixture.close();
    await removeTempDir(folder);
  }
}, hostTimeout(90_000));
