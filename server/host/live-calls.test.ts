import { describe, expect, it } from "vitest";

import { createLiveCallHost, type LiveCallHostDeps } from "./live-calls.ts";

function host(boxConfined: boolean) {
  const bot = { id: "bot-1", modelSelection: { instanceId: "codex-1", model: "" } };
  const deps = {
    store: { projectBotForTask: () => bot },
    registry: { get: () => ({ instanceId: "codex-1", driverKind: "codex", startLiveVoice: async () => ({}) }) },
    taskFolders: () => ({ privateWorkspace: "/work", pinnedCwd: null }),
    toolScopeForTurn: () => undefined,
    approvalModeForTurn: () => "ask",
    cloudGuestDriven: () => false,
    botApiThread: () => false,
    boxConfined: () => boxConfined,
  } as unknown as LiveCallHostDeps;
  return createLiveCallHost(deps);
}

describe("a Codex Live call", () => {
  it("runs confined on a Team Cloud whose machine refused the bot box, and open otherwise", () => {
    expect(host(true).liveCodexFor("bot-1", "thread-1")?.guestConfined).toBe(true);
    expect(host(false).liveCodexFor("bot-1", "thread-1")?.guestConfined).toBe(false);
  });
});
