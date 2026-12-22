// A bot's reply that tags the whole room wakes at most the cap, on an isolated fixture with the scripted engine. A
// person's own tag, as an app that never asks sends it, still reaches every bot.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlSeira } from "../scripts/control-seira.ts";
import { readJsonLines } from "./testing/json-lines.ts";

const NAMES = ["Ada", "Bo", "Cy", "Dee", "Eli", "Fay", "Gus", "Hal"];

it("caps a bot's group tag, and never a person's", async () => {
  const session = await launchVerificationServer(process.env, undefined, undefined, undefined, undefined, { scripted: true });
  const env = { SEIRA_URL: session.info.url };
  const cli = (...args: string[]) => runControlSeira(args, { env }) as Promise<any>;
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${session.info.url}${path}`, {
      method, headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const result = await response.json() as any;
    expect(response.ok, JSON.stringify(result)).toBe(true);
    return result;
  };
  try {
    const bots: { id: string; name: string }[] = [];
    for (const name of NAMES) bots.push((await cli("new-bot", "--name", name, "--section", "A")).bot);
    const { group: room } = await api("POST", "/api/groups", {
      name: "Many", memberIds: bots.map(({ id }) => id),
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: bots[0]!.id } },
    });
    const planPath = join(session.info.dataDir, "room-plan.json");
    const evidencePath = `${planPath}.evidence.jsonl`;
    const spoke = () => readJsonLines(evidencePath).map((turn: any) => bots.find(({ id }) => id === turn.botId)!.name);
    const say = async (text: string, turns: number) => {
      await api("POST", `/api/groups/${room.id}/messages`, { text });
      await expect.poll(() => spoke().length, { timeout: 60_000 }).toBeGreaterThanOrEqual(turns);
      expect((await cli("wait", "--channel", room.id, "--timeout", "45")).status).toBe("settled");
    };
    writeFileSync(planPath, JSON.stringify(Object.fromEntries(bots.map(({ id, name }) => [id, {
      turns: [{ reply: name === "Ada" ? "@all look at this, @Hal first" : name === "Bo" ? "@everyone seen" : `${name} here` }, { reply: `${name} again` }],
    }]))));

    await say("Start the review", 7);
    expect(spoke().toSorted()).toEqual(["Ada", "Bo", "Cy", "Dee", "Eli", "Fay", "Hal"]);
    const { group } = await api("POST", `/api/groups/${room.id}/tasks/${room.threadId}`);
    const skips = group.messages.filter((message: any) => message.tool?.name.includes("did not get that group tag")).map((message: any) => message.tool.name);
    expect(skips).toEqual([expect.stringMatching(/^notice: Gus did not get/)]);

    await say("@everyone wrap up", 15);
    expect(spoke().slice(7).toSorted()).toEqual(NAMES);
  } finally {
    await session.close();
  }
}, 180_000);
