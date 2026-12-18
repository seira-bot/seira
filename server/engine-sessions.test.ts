import { describe, expect, it } from "vitest";

import type { RuntimeEvent } from "./contracts.ts";
import { engineSessionsOfBot, engineSessionsOfThread, recordEngineSession } from "./engine-sessions.ts";
import type { Store } from "./store.ts";
import { recordProviderSession } from "./turn-context.ts";

const started = (threadId: string, sessionId: string | null, provider = "claudeAgent", providerInstanceId = "claude") =>
  ({ eventId: `e-${threadId}-${sessionId}`, provider, providerInstanceId, threadId, createdAt: "", type: "session.started", sessionId }) as unknown as RuntimeEvent;

describe("engine sessions", () => {
  it("stores the session id a turn started with its bot and thread", () => {
    const store = { setResumeCursor: () => {} } as unknown as Store;
    recordProviderSession(store, "bot-a", started("thread-1", "session-1"));
    expect(engineSessionsOfThread("thread-1")).toEqual([
      { threadId: "thread-1", botId: "bot-a", sessionId: "session-1", provider: "claudeAgent", instanceId: "claude", firstAt: expect.any(Number), lastAt: expect.any(Number) },
    ]);
  });

  it("keeps every session of a thread, and one row for a session started again", () => {
    recordEngineSession("bot-a", started("thread-2", "s1"), 100);
    recordEngineSession("bot-a", started("thread-2", "s2", "codex", "codex"), 200);
    recordEngineSession("bot-a", started("thread-2", "s1"), 300);
    const rows = engineSessionsOfThread("thread-2");
    expect(rows.map(({ sessionId, provider, firstAt, lastAt }) => ({ sessionId, provider, firstAt, lastAt }))).toEqual([
      { sessionId: "s1", provider: "claudeAgent", firstAt: 100, lastAt: 300 },
      { sessionId: "s2", provider: "codex", firstAt: 200, lastAt: 200 },
    ]);
  });

  it("tells apart bots that work in the same thread", () => {
    recordEngineSession("bot-a", started("room-1", "sa"), 1);
    recordEngineSession("bot-b", started("room-1", "sb"), 2);
    expect(engineSessionsOfThread("room-1").map((row) => [row.botId, row.sessionId])).toEqual([["bot-a", "sa"], ["bot-b", "sb"]]);
    expect(engineSessionsOfBot("bot-b").map((row) => [row.threadId, row.sessionId])).toEqual([["room-1", "sb"]]);
  });

  it("records nothing for a session without an id or another event", () => {
    recordEngineSession("bot-a", started("thread-3", null));
    recordEngineSession("bot-a", { ...started("thread-3", "s1"), type: "turn.started" } as unknown as RuntimeEvent);
    expect(engineSessionsOfThread("thread-3")).toEqual([]);
  });
});
