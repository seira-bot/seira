// The line that a goal is done, on a running server with the scripted engine: a lead bot whose last turn fails or says
// nothing leaves it to the app, a lead bot that answers does not, and a restart writes no second line.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchRestartableServer, type RestartableServer } from "./testing/restartable-server.ts";
import { readHandoffs } from "./testing/handoff-rows.ts";

let server: RestartableServer;
beforeAll(async () => { server = await launchRestartableServer({ scripted: true }); }, 60_000);
afterAll(async () => { await server?.close(); });

const api = async (method: string, path: string, body?: unknown): Promise<any> => {
  const response = await fetch(`${server.url}${path}`, {
    method, headers: { "content-type": "application/json", origin: server.url }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  expect(response.ok, `${method} ${path} ${response.status}`).toBe(true);
  return response.json();
};
const newBot = async (name: string) => {
  const { bot } = await api("POST", "/api/bots", { name });
  return { id: bot.id as string, chat: (await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Launch" })).task.threadId as string };
};
const rowsOf = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=100`)).messages as any[];
const doneLines = async (threadId: string) => (await rowsOf(threadId)).filter((row) => row.goalDone);
const leadStatus = (threadId: string) => readHandoffs(server.dataDir).find((node) => !node.parentId && node.threadId === threadId)?.status;

it("says that the goal is done when the lead bot does not, once, also after a restart", async () => {
  const [fails, answers, silent, late] = [await newBot("Fails"), await newBot("Answers"), await newBot("Silent"), await newBot("Late")];
  const [scout, writer] = [await newBot("Scout"), await newBot("Writer")];
  const gate = join(server.dataDir, "late-gate");
  const lead = (key: string, more: object) => ({ script: [
    { key, match: [`${key}-JOB`], steps: [{ arguments: { bot_ids: [scout.id], message: `${key}-FACTS: collect` } }, { arguments: { bot_ids: [writer.id], message: `${key}-TEXT: write` } }], reply: `${key}: asked both.` },
    { key: `${key}-MORE`, match: [`${key}-JOB`], repeat: true, ...more },
  ] });
  writeFileSync(server.planPath, JSON.stringify({
    [fails.id]: lead("FAILS", { failWith: "The engine went away" }),
    [answers.id]: lead("ANSWERS", { reply: "ANSWERS: here is all of it." }),
    [silent.id]: lead("SILENT", { reply: "" }),
    [late.id]: lead("LATE", { failWith: "The engine went away" }),
    [scout.id]: { script: ["FAILS", "ANSWERS", "SILENT", "LATE"].map((key) => ({ key: `${key}-S`, match: [`${key}-FACTS`], reply: `${key}: the facts.` })) },
    [writer.id]: { script: ["FAILS", "ANSWERS", "SILENT", "LATE"].map((key) => ({ key: `${key}-W`, match: [`${key}-TEXT`], repeat: true, reply: `${key}: the text.`, ...(key === "LATE" ? { gateFile: gate } : {}) })) },
  }));
  const ask = (key: string, bot: { id: string; chat: string }) => api("POST", `/api/bots/${bot.id}/messages`, { text: `${key}-JOB: launch it`, threadId: bot.chat });

  await ask("FAILS", fails);
  await expect.poll(() => doneLines(fails.chat), { timeout: 40_000 }).toHaveLength(1);
  const [line] = await doneLines(fails.chat);
  expect(line).toMatchObject({ tool: { name: "Done: FAILS-JOB: launch it", ok: true } });
  expect([scout.id, writer.id]).toContain(line.threadRef.botId);
  expect((await rowsOf(line.threadRef.threadId)).some((row) => /FAILS: the (?:facts|text)\./.test(row.text ?? ""))).toBe(true);

  await ask("ANSWERS", answers);
  await expect.poll(() => leadStatus(answers.chat), { timeout: 40_000 }).toBe("completed");
  expect(await doneLines(answers.chat)).toEqual([]);

  // The server gives a turn without words a result of its own, and the person sees none of it.
  await ask("SILENT", silent);
  await expect.poll(() => doneLines(silent.chat), { timeout: 40_000 }).toHaveLength(1);

  // The restart falls between the two parts of the third goal.
  await ask("LATE", late);
  const partsOf = () => readHandoffs(server.dataDir).filter((node) => node.parentId && node.text.startsWith("LATE-")).map((node) => node.status).sort();
  await expect.poll(partsOf, { timeout: 40_000 }).toEqual(["completed", "running"]);
  expect(await doneLines(late.chat)).toEqual([]);
  await server.stop();
  writeFileSync(gate, "go");
  await server.start();
  await expect.poll(() => doneLines(late.chat), { timeout: 60_000 }).toHaveLength(1);
  await server.stop();
  await server.start();
  expect(await doneLines(late.chat)).toHaveLength(1);
  expect(await doneLines(fails.chat)).toHaveLength(1);
}, 240_000);
