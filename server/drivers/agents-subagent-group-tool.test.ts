import { expect, it } from "vitest";

import { availableTools, catalogProfileFromEnv } from "./agents-catalog.ts";
import { callProposeHelpersTool } from "./agents-subagent-group-tool.ts";

const names = (env: NodeJS.ProcessEnv) => availableTools(catalogProfileFromEnv(env)).map(({ name }) => name);

it("is listed only where groups are turned on, and never in a room", () => {
  expect(names({})).not.toContain("propose_helpers");
  expect(names({ SEIRA_SUBAGENT_GROUPS: "1", SEIRA_ROOM: "1" })).not.toContain("propose_helpers");
  expect(names({ SEIRA_SUBAGENT_GROUPS: "1" }).filter((name) => !names({}).includes(name))).toEqual(["propose_helpers"]);
});

it("says that the person decides on the files a task changed, and the bot can't", () => {
  const described = JSON.stringify(availableTools(catalogProfileFromEnv({ SEIRA_SUBAGENT_GROUPS: "1" })).find(({ name }) => name === "propose_helpers"));
  expect(described).toContain("the person brings its changes into this chat's folder or discards them, on the card; you can't do either");
});

it("sends the tasks alone, and tells the bot to wait for the person or what to correct", async () => {
  const sent: unknown[] = [];
  const call = (answer: Record<string, unknown>) => callProposeHelpersTool({ tasks: [{ id: "a" }], approve: true }, async (path, init) => { sent.push([path, JSON.parse(init.body)]); return answer; });
  const proposed = await call({ id: "g", tasks: [{ id: "a", title: "Look", instanceId: "claude", model: "opus" }] });
  expect(proposed.isError).toBeUndefined();
  expect(proposed.text).toContain("- Look: claude / opus\nNothing runs until the person approves it");
  expect(await call({ error: 'Task "a": no.' })).toEqual({ text: 'Couldn\'t propose those helper tasks:\nTask "a": no.', isError: true });
  expect(sent).toEqual(Array(2).fill(["/api/internal/subagent-groups", { tasks: [{ id: "a" }] }]));
});
