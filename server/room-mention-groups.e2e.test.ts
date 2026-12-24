// A named group in a room wakes only its bots, for a person's line and for a bot's reply, and follows the room's members.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlSeira } from "../scripts/control-seira.ts";
import { readJsonLines } from "./testing/json-lines.ts";

it("wakes only the bots of a tagged group, and drops a bot that leaves the room", async () => {
  const session = await launchVerificationServer(process.env, undefined, undefined, undefined, undefined, { scripted: true });
  const cli = (...args: string[]) => runControlSeira(args, { env: { SEIRA_URL: session.info.url } }) as Promise<any>;
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${session.info.url}${path}`, {
      method, headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() as any };
  };
  try {
    const ids: Record<string, string> = {};
    for (const name of ["Atlas", "Quill", "Pepper", "Scout"]) ids[name] = (await cli("new-bot", "--name", name, "--section", "Operations")).bot.id;
    const { group: room } = (await call("POST", "/api/groups", {
      name: "Desk", memberIds: Object.values(ids), setup: { bulletin: "", defaultResponder: { kind: "mentions" } },
    })).body;
    expect(room.mentionGroups).toEqual([]);
    const save = (mentionGroups: unknown) => call("PATCH", `/api/groups/${room.id}`, { mentionGroups });
    const groups = [{ name: "Reviewers", memberIds: [ids.Quill, ids.Pepper] }, { name: "Scouts", memberIds: [ids.Scout] }];
    expect((await save(groups)).body.group.mentionGroups).toEqual(groups);
    for (const name of ["room", "Operations", "atlas"]) expect((await save([{ name, memberIds: [ids.Quill] }])).status, name).toBe(400);

    const planPath = join(session.info.dataDir, "room-plan.json");
    const turns = (...replies: string[]) => ({ turns: replies.map((reply) => ({ reply })) });
    writeFileSync(planPath, JSON.stringify({
      [ids.Atlas]: turns("Not asked"), [ids.Quill]: turns("Done, @Scouts can go on", "Second"), [ids.Pepper]: turns("Looks good", "Second"), [ids.Scout]: turns("On it"),
    }));
    const spoke = () => readJsonLines(`${planPath}.evidence.jsonl`).map((turn: any) => Object.keys(ids).find((name) => ids[name] === turn.botId)).sort();
    expect((await call("POST", `/api/groups/${room.id}/messages`, { text: "@reviewers please look" })).status).toBe(202);
    await expect.poll(spoke, { timeout: 60_000 }).toEqual(["Pepper", "Quill", "Scout"]);
    expect((await cli("wait", "--channel", room.id, "--timeout", "45")).status).toBe("settled");
    expect(spoke()).toEqual(["Pepper", "Quill", "Scout"]);

    expect((await call("POST", `/api/groups/${room.id}/messages`, { text: "stop @Reviewers" })).status).toBe(202);
    const held = async () => Object.keys((await call("GET", "/api/bots?messages=1")).body.groups.find((one: any) => one.id === room.id).holds ?? {}).sort();
    expect(await held()).toEqual([ids.Quill, ids.Pepper].sort());
    expect(spoke()).toEqual(["Pepper", "Quill", "Scout"]);

    const left = await call("PATCH", `/api/groups/${room.id}`, { memberIds: [ids.Atlas, ids.Quill, ids.Scout] });
    expect(left.body.group.mentionGroups[0].memberIds).toEqual([ids.Quill]);
    expect((await call("DELETE", `/api/bots/${ids.Scout}`)).status).toBe(200);
    const bots = (await call("GET", "/api/bots?messages=1")).body;
    expect(bots.groups.find((one: any) => one.id === room.id).mentionGroups).toEqual([{ name: "Reviewers", memberIds: [ids.Quill] }, { name: "Scouts", memberIds: [] }]);
  } finally {
    await session.close();
  }
}, 150_000);
