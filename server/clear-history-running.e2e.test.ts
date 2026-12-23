// Real server; only the provider's planning is scripted.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlSeira } from "../scripts/control-seira.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

it("keeps a conversation that waits for a teammate, and the teammate's, until the work is done", async () => {
  const fixture = await launchVerificationServer({}, undefined, undefined, undefined, undefined, { scripted: true });
  const { url, dataDir } = fixture.info;
  const planPath = join(dataDir, "room-plan.json"), gate = join(dataDir, "gate");
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${url}${path}`, { method, headers: { "content-type": "application/json", origin: url }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(10_000) });
    const result = await response.json() as any;
    expect(response.status, `${method} ${path}: ${JSON.stringify(result)}`).toBe(200);
    return result;
  };
  const cli = (...args: string[]) => runControlSeira([...args, "--url", url]) as Promise<any>;
  const task = async (botId: string, match: (task: any) => boolean) => (await api("GET", "/api/bots")).bots.find((bot: any) => bot.id === botId).tasks.find(match);
  const clearAll = async () => {
    const preview = await api("GET", "/api/storage/history");
    return api("POST", "/api/storage/history/clear", { bot: null, before: preview.before });
  };
  try {
    const lead = (await cli("new-bot", "--name", "Clive", "--section", "Operations")).bot;
    await api("PATCH", `/api/bots/${lead.id}`, { chiefOfStaff: true });
    const ada = (await cli("new-bot", "--name", "Ada", "--section", "Operations")).bot;
    writeFileSync(planPath, JSON.stringify({
      [ada.id]: { turns: [{ reply: "Ada checked the fixture report.", gateFile: gate }] },
      [lead.id]: { turns: [{ steps: [{ tool: "coordinate_bots", arguments: { bot_ids: [ada.id], request_key: "check", message: "Check the fixture report and say what you found." } }], reply: "Asked Ada." }, { reply: "Ada is done." }] },
    }));
    const thread = lead.activeTaskId as string;
    await cli("send", "--bot", lead.id, "--task", thread, "--text", "Have Ada look at it.");
    await expect.poll(async () => (await task(lead.id, (one) => one.threadId === thread))?.waitingForTeammates, { timeout: 25_000 }).toBe(true);
    expect((await task(lead.id, (one) => one.threadId === thread)).busy).toBeFalsy();

    // A turn that starts between the preview and the clear keeps its conversation but is not counted as running.
    await expect.poll(async () => Boolean(await task(ada.id, (one) => one.busy)), { timeout: 25_000 }).toBe(true);

    expect((await clearAll()).running).toBe(2);
    expect(await task(lead.id, (one) => one.threadId === thread)).toBeTruthy();

    writeFileSync(gate, "");
    expect((await cli("wait", "--bot", lead.id, "--task", thread, "--timeout", "25")).status).toBe("settled");
    expect(JSON.stringify(await api("GET", `/api/threads/${thread}/messages?limit=100`))).toContain("Ada is done.");
    await expect.poll(async () => (await clearAll()).running, { timeout: 10_000 }).toBe(0);
    expect(await task(lead.id, (one) => one.threadId === thread)).toBeUndefined();
  } finally {
    await fixture.close();
  }
}, hostTimeout(120_000));
