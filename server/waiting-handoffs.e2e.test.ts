// A hand-off that waits for an earlier one, end to end on the scripted engine (docs/runtime-contract.md §2): it starts by
// itself once the earlier one is done, and when the earlier one fails only the person starts or closes it, on the Board or
// on its card.
import { writeFileSync } from "node:fs";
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
    const lead = (await cli("new-bot", "--name", "Lead")).bot;
    const numbers = (await cli("new-bot", "--name", "Numbers")).bot;
    const writer = (await cli("new-bot", "--name", "Writer")).bot;
    const planPath = join(session.info.dataDir, "room-plan.json");
    const gate = (name: string) => join(session.info.dataDir, name);
    const handOut = (key: string) => [
      { arguments: { bot_ids: [numbers.id], message: `${key}-NUMBERS: collect the figures`, thread: "new" }, capture: { first: "\"requestId\":\\s*\"([^\"]+)\"" } },
      { arguments: { bot_ids: [writer.id], message: `${key}-WRITE: write the announcement`, thread: "new", waits_for: ["{{first}}"] } },
    ];
    writeFileSync(planPath, JSON.stringify({
      [lead.id]: { script: [
        { key: "W1", match: ["W1-JOB"], steps: handOut("W1"), reply: "W1: handed out." },
        { key: "W1-DONE", match: ["W1-JOB"], reply: "W1-DONE" },
        { key: "W2", match: ["W2-JOB"], steps: handOut("W2"), reply: "W2: handed out." },
        { key: "W2-MORE", match: ["W2-JOB"], repeat: true, reply: "W2-MORE" },
        { key: "W3", match: ["W3-JOB"], steps: handOut("W3"), reply: "W3: handed out." },
        { key: "W3-MORE", match: ["W3-JOB"], repeat: true, reply: "W3-MORE" },
        { key: "BAD", match: ["BAD-JOB"], steps: [{ arguments: { bot_ids: [writer.id], message: "BAD: never sent", waits_for: ["as_unknown"] }, expectError: true }], reply: "BAD: refused." },
      ] },
      [numbers.id]: { script: [
        { key: "N1", match: ["W1-NUMBERS"], gateFile: gate("n1"), reply: "N1: 42." },
        { key: "N2", match: ["W2-NUMBERS"], failWith: "The figures are gone" },
        { key: "N3", match: ["W3-NUMBERS"], failWith: "The figures are gone" },
      ] },
      [writer.id]: { script: [{ key: "T1", match: ["W1-WRITE"], reply: "T1: written." }, { key: "T2", match: ["W2-WRITE"], reply: "T2: written." }] },
    }));
    const keys = (botId: string) => (readJsonLines(`${planPath}.evidence.jsonl`) as any[]).filter((turn) => turn.botId === botId).map((turn) => turn.planKey);
    const card = async (title: string) => ((await api("/api/board")).cards as any[]).find((one) => one.title.startsWith(title));
    const ask = (key: string) => cli("send", "--bot", lead.id, "--task", lead.activeTaskId, "--text", `${key}-JOB: launch it`);

    await ask("BAD");
    await expect.poll(() => keys(lead.id), { timeout: 20_000 }).toContain("BAD");
    const refusal = (readJsonLines(`${planPath}.evidence.jsonl`) as any[]).find((turn) => turn.planKey === "BAD").evidence.find((entry: any) => entry.step).response.result;
    expect(JSON.stringify(refusal)).toContain("is not an earlier hand-off of this goal");

    await ask("W1");
    await expect.poll(() => card("W1-WRITE"), { timeout: 20_000 }).toBeTruthy();
    expect(await card("W1-WRITE")).toMatchObject({ column: "todo", state: "queued", waitsFor: [(await card("W1-NUMBERS")).id] });
    expect(keys(writer.id)).toEqual([]);
    writeFileSync(gate("n1"), "go");
    await expect.poll(async () => (await card("W1-WRITE"))?.state, { timeout: 20_000 }).toBe("completed");
    await expect.poll(() => keys(lead.id), { timeout: 20_000 }).toContain("W1-DONE");

    await ask("W2");
    await expect.poll(async () => (await card("W2-WRITE"))?.column, { timeout: 20_000 }).toBe("needs-you");
    const blocked = await card("W2-WRITE");
    expect(blocked.question).toBe("This waited for work by Numbers that was not done. Start it anyway, or close it?");
    expect(keys(writer.id)).toEqual(["T1"]);
    const rows = (await api(`/api/threads/${blocked.threadId}/messages`)).messages as any[];
    expect(rows.find((row) => row.card)?.card.options).toEqual(["Start it anyway", "Close it"]);
    await api("/api/board/move", { cardId: blocked.id, column: "working" });
    await expect.poll(async () => (await card("W2-WRITE"))?.state, { timeout: 20_000 }).toBe("completed");
    expect(keys(writer.id)).toEqual(["T1", "T2"]);

    await ask("W3");
    await expect.poll(async () => (await card("W3-WRITE"))?.column, { timeout: 20_000 }).toBe("needs-you");
    const closing = await card("W3-WRITE");
    const requestId = ((await api(`/api/threads/${closing.threadId}/messages`)).messages as any[]).find((row) => row.card).card.requestId;
    await api(`/api/threads/${closing.threadId}/respond`, { requestId, behavior: "answer", message: "Close it" });
    await expect.poll(() => card("W3-WRITE"), { timeout: 20_000 }).toBeUndefined();
    expect(keys(writer.id)).toEqual(["T1", "T2"]);
  } finally {
    await session.close();
  }
}, 120_000);
