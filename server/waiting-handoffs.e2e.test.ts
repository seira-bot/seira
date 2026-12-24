// A hand-off that waits for an earlier one, end to end on the scripted engine (docs/runtime-contract.md §2): it starts by
// itself once the earlier one is done, and when the earlier one fails only the person starts or closes it, on the Board or
// on its card.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlSeira } from "../scripts/control-seira.ts";
import { request } from "../scripts/mcp-server.ts";
import { readJsonLines } from "./testing/json-lines.ts";

it("starts waiting work when the earlier work is done, and asks the person when it is not", async () => {
  const session = await launchVerificationServer(process.env, undefined, undefined, undefined, undefined, { scripted: true });
  const cli = (...args: string[]) => runControlSeira(args, { env: { SEIRA_URL: session.info.url } }) as Promise<any>;
  const api = (path: string, body?: unknown, method = "POST") =>
    request(path, body === undefined ? {} : { method, body: JSON.stringify(body) }, session.info.url) as Promise<any>;
  try {
    // One bot for each piece of the test, so no turn of an earlier piece can take a later request.
    const leads: Record<string, any> = {};
    for (const key of ["BAD", "W1", "W2", "W3", "ASK"]) leads[key] = (await cli("new-bot", "--name", `Lead ${key}`)).bot;
    const numbers = (await cli("new-bot", "--name", "Numbers")).bot;
    const writer = (await cli("new-bot", "--name", "Writer")).bot;
    const planPath = join(session.info.dataDir, "room-plan.json");
    const gate = (name: string) => join(session.info.dataDir, name);
    const handOut = (key: string) => [
      { arguments: { bot_ids: [numbers.id], message: `${key}-NUMBERS: collect the figures`, thread: "new" }, capture: { first: "\"requestId\":\\s*\"([^\"]+)\"" } },
      { arguments: { bot_ids: [writer.id], message: `${key}-WRITE: write the announcement`, thread: "new", waits_for: ["{{first}}"] } },
    ];
    writeFileSync(planPath, JSON.stringify({
      [leads.BAD.id]: { script: [{ key: "BAD", match: ["BAD-JOB"], steps: [{ arguments: { bot_ids: [writer.id], message: "BAD: never sent", waits_for: ["as_unknown"] }, expectError: true },
        { arguments: { bot_ids: [writer.id], message: "BAD: never sent", answers: "as_unknown", waits_for: ["as_unknown"] }, expectError: true }], reply: "BAD: refused." }] },
      ...Object.fromEntries(["W1", "W2", "W3"].map((key) => [leads[key].id, { script: [
        { key, match: [`${key}-JOB`], steps: handOut(key), reply: `${key}: handed out.` },
        { key: `${key}-MORE`, match: [`${key}-JOB`], repeat: true, reply: `${key}-MORE` },
      ] }])),
      [leads.ASK.id]: { script: [
        { key: "ASK", match: ["ASK-JOB"], steps: [{ arguments: { bot_ids: [numbers.id], message: "ASK-NUMBERS: collect the figures" } }], reply: "ASK: handed out." },
        { key: "PAST", match: ["PAST-JOB"], steps: [{ arguments: { bot_ids: [numbers.id], message: "Then check them", waits_for: ["as_unknown"] }, expectError: true }], reply: "PAST: refused." },
        { key: "ASK-MORE", match: ["ASK-JOB"], repeat: true, reply: "ASK-MORE" },
      ] },
      [numbers.id]: { script: [
        { key: "N0", match: ["ASK-NUMBERS"], reply: "NEEDS INPUT: Which list?" },
        { key: "N1", match: ["W1-NUMBERS"], gateFile: gate("n1"), reply: "N1: 42." },
        { key: "N2", match: ["W2-NUMBERS"], failWith: "The figures are gone" },
        { key: "N3", match: ["W3-NUMBERS"], failWith: "The figures are gone" },
      ] },
      [writer.id]: { script: [{ key: "T1", match: ["W1-WRITE"], reply: "T1: written." }, { key: "T2", match: ["W2-WRITE"], reply: "T2: written." }, { key: "CHAT", match: ["CHAT-JOB"], gateFile: gate("chat"), reply: "CHAT: done." }] },
    }));
    const keys = (botId: string) => (readJsonLines(`${planPath}.evidence.jsonl`) as any[]).filter((turn) => turn.botId === botId).map((turn) => turn.planKey);
    const card = async (title: string) => ((await api("/api/board")).cards as any[]).find((one) => one.title.startsWith(title));
    const ask = (key: string, lead = leads[key]) => cli("send", "--bot", lead.id, "--task", lead.activeTaskId, "--text", `${key}-JOB: launch it`);

    await ask("BAD");
    await expect.poll(() => keys(leads.BAD.id), { timeout: 20_000 }).toContain("BAD");
    const refusals = (readJsonLines(`${planPath}.evidence.jsonl`) as any[]).find((turn) => turn.planKey === "BAD").evidence.filter((entry: any) => entry.step).map((entry: any) => JSON.stringify(entry.response.result));
    expect(refusals).toEqual([expect.stringContaining("is not an earlier hand-off of this goal"), expect.stringContaining("leave waits_for out")]);

    await ask("W1");
    await expect.poll(() => card("W1-WRITE"), { timeout: 20_000 }).toBeTruthy();
    expect(await card("W1-WRITE")).toMatchObject({ column: "todo", state: "queued", waitsFor: [(await card("W1-NUMBERS")).id] });
    expect(keys(writer.id)).toEqual([]);
    writeFileSync(gate("n1"), "go");
    await expect.poll(async () => (await card("W1-WRITE"))?.state, { timeout: 20_000 }).toBe("completed");
    await expect.poll(() => keys(leads.W1.id), { timeout: 20_000 }).toContain("W1-MORE");

    await ask("W2");
    await expect.poll(async () => (await card("W2-WRITE"))?.column, { timeout: 20_000 }).toBe("needs-you");
    const blocked = await card("W2-WRITE");
    expect(blocked.question).toBe("Not started, because the work by Numbers that this waited for was not done: “W2-WRITE: write the announcement”. Start it anyway, or close it?");
    expect(keys(writer.id)).toEqual(["T1"]);
    const rows = (await api(`/api/threads/${blocked.threadId}/messages`)).messages as any[];
    expect(rows.find((row) => row.card)?.card.options).toEqual(["Start it anyway", "Close it"]);
    await api("/api/board/move", { cardId: blocked.id, column: "working" });
    await expect.poll(async () => (await card("W2-WRITE"))?.state, { timeout: 20_000 }).toBe("completed");
    expect(keys(writer.id)).toEqual(["T1", "T2"]);

    await ask("W3");
    await expect.poll(async () => (await card("W3-WRITE"))?.column, { timeout: 20_000 }).toBe("needs-you");
    const closing = await card("W3-WRITE");
    const type = (text: string) => cli("send", "--bot", writer.id, "--task", closing.threadId, "--text", text);
    const busy = async () => ((await api("/api/bots")).bots as any[]).find((one) => one.id === writer.id).tasks.find((one: any) => one.threadId === closing.threadId).busy === true;
    // A line for the turn that runs there is not a decision about the waiting work, whatever its words.
    await type("CHAT-JOB: what is the plan?");
    await expect.poll(busy, { timeout: 20_000 }).toBe(true);
    await type("Close it");
    expect(await card("W3-WRITE")).toMatchObject({ column: "needs-you" });
    writeFileSync(gate("chat"), "go");
    await expect.poll(busy, { timeout: 20_000 }).toBe(false);
    expect(await card("W3-WRITE")).toMatchObject({ column: "needs-you" });
    await type("Close it");
    await expect.poll(() => card("W3-WRITE"), { timeout: 20_000 }).toBeUndefined();
    expect(keys(writer.id).filter((key) => key?.startsWith("T"))).toEqual(["T1", "T2"]);

    // Work that waits is never taken for the answer to a question that its bot has open.
    await ask("ASK");
    // The turns that ran are in the message of a failure, so a slow machine's failure says where it stopped.
    await expect.poll(async () => ({ card: await card("ASK-NUMBERS"), numbers: keys(numbers.id) }), { timeout: 20_000 })
      .toMatchObject({ card: { question: "Which list?" }, numbers: ["N1", "N2", "N3", "N0"] });
    await expect.poll(() => keys(leads.ASK.id), { timeout: 20_000 }).toContain("ASK-MORE");
    await ask("PAST", leads.ASK);
    await expect.poll(() => keys(leads.ASK.id), { timeout: 20_000 }).toContain("PAST");
    expect(await card("ASK-NUMBERS")).toMatchObject({ column: "needs-you", question: "Which list?" });
  } catch (error) {
    // The server's own words on a failure that shows only on another machine.
    const unplanned = (readJsonLines(join(session.info.dataDir, "room-plan.json.evidence.jsonl")) as any[]).filter((turn) => turn.unplanned);
    for (const turn of unplanned) console.error(JSON.stringify({ prompt: turn.prompt, messages: await api(`/api/threads/${turn.threadId}/messages`) }));
    console.error(readFileSync(session.info.logPath, "utf8").slice(-6_000));
    throw error;
  } finally {
    await session.close();
  }
}, 120_000);
