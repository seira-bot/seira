import { describe, expect, it } from "vitest";

import { createLiveCallHost, type LiveCallHostDeps } from "./live-calls.ts";

function host(boxConfined: boolean, skills: { confined: boolean; folders?: boolean[] } = { confined: false }) {
  const bot = { id: "bot-1", modelSelection: { instanceId: "codex-1", model: "" } };
  const deps = {
    store: { projectBotForTask: () => bot },
    registry: { get: () => ({ instanceId: "codex-1", driverKind: "codex", startLiveVoice: async () => ({}) }) },
    taskFolders: (_bot: unknown, _threadId: unknown, _instance: unknown, skillsConfined: boolean) => { skills.folders?.push(skillsConfined); return { privateWorkspace: "/work", pinnedCwd: null }; },
    toolScopeForTurn: () => undefined,
    approvalModeForTurn: () => "ask",
    cloudGuestDriven: () => false,
    botApiThread: () => false,
    skillFence: () => skills.confined,
    boxConfined: () => boxConfined,
  } as unknown as LiveCallHostDeps;
  return createLiveCallHost(deps);
}

describe("a Codex Live call", () => {
  it("runs confined on a Team Cloud whose machine refused the bot box, and open otherwise", () => {
    expect(host(true).liveCodexFor("bot-1", "thread-1")?.guestConfined).toBe(true);
    expect(host(false).liveCodexFor("bot-1", "thread-1")?.guestConfined).toBe(false);
  });

  it("leaves the bot's skills out of a conversation that reads none, also when they change during the call's start, and out of no other", async () => {
    const box = { confined: false, folders: [] as boolean[] };
    expect(host(true, box).liveCodexFor("bot-1", "thread-1")?.skillsConfined).toBe(false);
    const skills = { confined: true, folders: box.folders }, call = host(false, skills).liveCodexFor("bot-1", "thread-1")!;
    expect([call.skillsConfined, ...skills.folders]).toEqual([true, false, true]);
    skills.confined = false;
    const input = { cwd: "/work", botId: "bot-1", model: null, guestConfined: false, skillsConfined: true } as Parameters<typeof call.startLiveVoice>[0];
    await expect(call.startLiveVoice(input)).rejects.toThrow("The call settings changed");
  });
});
