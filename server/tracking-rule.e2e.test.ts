// The tracking rule on a running server: real hand-offs, goals and a routine's run, with fake engines.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";

import { launchVerificationServer, type VerificationServer } from "../scripts/control-seira.ts";
import { readHandoffs } from "./testing/handoff-rows.ts";

let fixture: VerificationServer;
beforeAll(async () => { fixture = await launchVerificationServer(undefined, undefined, undefined, undefined, undefined, { scripted: true }); }, 60_000);
afterAll(async () => { await fixture?.close(); });

const api = async (method: string, path: string, body?: unknown): Promise<any> => {
  const response = await fetch(`${fixture.info.url}${path}`, {
    method, headers: { "content-type": "application/json", origin: fixture.info.url }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  expect(response.ok, `${method} ${path} ${response.status}`).toBe(true);
  return response.json();
};
const newBot = async (name: string) => (await api("POST", "/api/bots", { name, section: "Team" })).bot as { id: string; activeTaskId: string };
const newThread = async (botId: string) => (await api("POST", `/api/bots/${botId}/tasks`, { title: "Launch" })).task.threadId as string;
const marks = async (threadId: string) => ((await api("GET", `/api/threads/${threadId}/messages?limit=50`)).messages as any[]).filter((row) => row.tracking).map((row) => row.tracking);

it("marks real hand-offs, deadlines and goals, and leaves a consult and plain questions alone", async () => {
  const [lead, mate] = [await newBot("Lead"), await newBot("Mate")];
  await api("PATCH", `/api/bots/${lead.id}`, { chiefOfStaff: true, managedSections: ["Team"], acknowledgePeerScope: true });
  const plan = (consult: boolean) => writeFileSync(join(fixture.info.dataDir, "room-plan.json"), JSON.stringify({
    [lead.id]: { steps: [{ arguments: { bot_ids: [mate.id], message: consult ? "Is blue better?" : "Fetch the prices", ...(consult ? { consult: true } : {}) } }], reply: "Asked", resumeReply: "Have it" },
    [mate.id]: { reply: "Here it is" },
  }));
  const completed = () => readHandoffs(fixture.info.dataDir).filter((node: any) => node.parentId && node.status === "completed").length;
  const send = (threadId: string, text: string, more: object = {}) => api("POST", `/api/bots/${lead.id}/messages`, { text, threadId, ...more });

  plan(true);
  const advice = await newThread(lead.id);
  await send(advice, "Ask your teammate which colour is better");
  await expect.poll(completed, { timeout: 30_000 }).toBe(1);
  expect(await marks(advice)).toEqual([]);

  plan(false);
  const work = await newThread(lead.id);
  await send(work, "Ask your teammate for the prices");
  await expect.poll(completed, { timeout: 30_000 }).toBe(2);
  await expect.poll(() => marks(work), { timeout: 15_000 }).toEqual(["tracked"]);
  const child = readHandoffs(fixture.info.dataDir).filter((node: any) => node.parentId && node.botId === mate.id).map((node: any) => node.threadId);
  for (const threadId of new Set(child)) expect(await marks(threadId as string)).toEqual([]);
  const cardOf = async (threadId: string) => (await api("GET", "/api/board")).cards.find((card: any) => card.id === `thread:${threadId}`);
  await expect.poll(() => cardOf(work), { timeout: 30_000 }).toMatchObject({ column: "working", idle: true, botId: lead.id, statusLine: "Have it" });
  expect(await cardOf(advice)).toBeUndefined();
  const { cards } = await api("GET", "/api/board?goals=1");
  const goalCard = cards.find((card: any) => card.kind === "goal" && card.threadId === work);
  expect(goalCard).toMatchObject({ column: "done", title: "Ask your teammate for the prices", botId: lead.id, statusLine: "Have it", children: { done: 1, total: 1 } });
  expect(cards.filter((card: any) => card.parentCardId === goalCard.id).map((card: any) => card.kind).sort()).toEqual(["handoff", "thread"]);

  const dated = await newThread(mate.id);
  await api("POST", `/api/bots/${mate.id}/messages`, { text: "What is due by Friday?", threadId: dated });
  await api("POST", `/api/bots/${mate.id}/messages`, { text: "Get the launch ready by Friday.", threadId: dated });
  await expect.poll(() => marks(dated), { timeout: 15_000 }).toEqual(["tracked"]);

  const goal = await newThread(mate.id);
  await api("POST", `/api/bots/${mate.id}/messages`, { text: "Tidy the notes", threadId: goal, mode: "goal" });
  await expect.poll(() => marks(goal), { timeout: 15_000 }).toEqual(["tracked"]);
}, 120_000);

it("keeps the person's own words of a queued reply, for the title of its goal", async () => {
  const bot = await newBot("Asker");
  const plan = (more: object) => writeFileSync(join(fixture.info.dataDir, "room-plan.json"), JSON.stringify({ [bot.id]: { reply: "Asked", ...more } }));
  const threadId = await newThread(bot.id);
  const send = (text: string, more: object = {}) => api("POST", `/api/bots/${bot.id}/messages`, { text, threadId, ...more });
  const rows = async () => (await api("GET", `/api/threads/${threadId}/messages?limit=50`)).messages as any[];
  plan({});
  await send("Hello");
  await expect.poll(async () => (await rows()).some((row) => row.role === "bot" && row.text === "Asked"), { timeout: 30_000 }).toBe(true);
  const said = (await rows()).find((row) => row.text === "Asked").id;
  plan({ delayMs: 3_000 });
  await send("Get last year's prices");
  expect((await send("Now compare them with this year", { replyToId: said, followUp: "queue" })).queued).toBe(true);
  const root = () => readHandoffs(fixture.info.dataDir).find((node: any) => !node.parentId && node.threadId === threadId && node.text.includes("compare them with this year")) as any;
  await expect.poll(() => Boolean(root()), { timeout: 60_000 }).toBe(true);
  expect(root().text, "the turn also gets the quoted message").not.toBe("Now compare them with this year");
  expect(root().asked).toBe("Now compare them with this year");
}, 120_000);

it("leaves a routine's goal in a room alone, with a deadline in its words", async () => {
  const bot = await newBot("Runner");
  const { group } = await api("POST", "/api/groups", { name: "Reviews", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
  const { routine } = await api("POST", "/api/routines", {
    name: "Review", prompt: "Get the review ready by Friday.", target: "room-goal", groupId: group.id, botId: bot.id, runOn: "seira",
    schedule: { type: "once", at: Date.now() + 60 * 60_000 }, durationMinutes: 30,
  });
  const { run } = await api("POST", `/api/routines/${routine.id}/run`);
  let threadId = "";
  await expect.poll(async () => {
    threadId = (await api("GET", "/api/routines")).runs.find((one: any) => one.id === run.id)?.threadId ?? "";
    return threadId ? (await api("GET", `/api/threads/${threadId}/messages?limit=50`)).messages.some((row: any) => row.kind === "goal.run") : false;
  }, { timeout: 30_000 }).toBe(true);
  expect(await marks(threadId)).toEqual([]);
}, 60_000);
