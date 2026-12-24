// Against the real server: which line answers the setup question is decided in server/index.ts.
import { expect, it } from "vitest";
import { launchVerificationServer, runControlSeira } from "../scripts/control-seira.ts";

it("the setup question waits on after a line that was typed before it", async () => {
  const fixture = await launchVerificationServer();
  const { url } = fixture.info;
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(url + path, { method, headers: { "content-type": "application/json", origin: url }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const answer = await response.json() as any;
    expect(response.ok, `${method} ${path}: ${JSON.stringify(answer)}`).toBe(true);
    return answer;
  };
  try {
    const { bot } = await api("POST", "/api/bots", { name: "Ava" });
    const { threadId } = bot;
    await api("POST", `/api/bots/${bot.id}/setup-request`, { threadId });
    const { servedFor } = await api("GET", "/api/bots?messages=0");
    const settled = () => runControlSeira(["wait", "--bot", bot.id, "--task", threadId, "--timeout", "20", "--url", url]);
    await api("POST", `/api/bots/${bot.id}/messages`, { text: "An older thought", threadId, sendId: "waited-send-0003-abcd", waitedFor: servedFor });
    expect(await settled()).toMatchObject({ status: "settled" });
    await api("POST", `/api/bots/${bot.id}/messages`, { text: "Sort my inbox every morning", threadId });
    const lines = ((await api("GET", `/api/threads/${threadId}/messages`)).messages as any[]).filter((message) => message.role === "user");
    expect(lines.map((line) => [line.text, line.setupRequest])).toEqual([["An older thought", undefined], ["Sort my inbox every morning", true]]);
  } finally { await fixture.close(); }
}, 60_000);
