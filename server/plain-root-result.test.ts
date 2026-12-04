import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { createCoordinator, type CoordinatorHost, type HandoffView, type HostTurnResult } from "./coordinator.ts";
import { plainRootResult } from "./plain-root-result.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { readHandoffs } from "./testing/handoff-rows.ts";

function fakeHost(): CoordinatorHost {
  return {
    validate: vi.fn(() => undefined),
    busy: vi.fn(() => false),
    run: vi.fn(async (node: HandoffView) => ({ ok: true, text: `${node.botId} done` })),
    report: vi.fn(),
    changed: vi.fn(),
    names: vi.fn((node: HandoffView) => ({ requester: "Chief", assignee: node.botId })),
    park: vi.fn(),
    levelOf: vi.fn(() => ({ level: "ask" as const })),
    chiefOf: vi.fn(() => false),
  };
}

const CAPPED: HostTurnResult = {
  ok: true,
  text: "half",
  evidence: { okToolCalls: 3 },
  cap: { note: "The step cap was reached.", handoffPath: "/handoffs/1.md" },
  cards: { question: "Connect GitHub", ids: ["msg-1"] },
};

function endRoot(result: HostTurnResult) {
  const dir = mkdtempSync(join(tmpdir(), "plain-root-"));
  const host = fakeHost();
  try {
    const coordinator = createCoordinator({ dataDir: dir, host, log: () => {} });
    coordinator.beginTurn({ id: "step-1", address: { botId: "writer", threadId: "writer-chat" }, brief: "Write the draft", level: "auto",
      origin: { kind: "user", request: "Write the draft" } });
    coordinator.endTurn("step-1", result);
    const rows = readHandoffs(dir);
    coordinator.close();
    return { rows, host };
  } finally {
    removeTempDir(dir);
  }
}

describe("plainRootResult", () => {
  it("keeps the outcome and drops the step cap and the cards", () => {
    expect(plainRootResult({ ...CAPPED, stalled: true })).toEqual({ ok: true, text: "half", evidence: { okToolCalls: 3 }, stalled: true });
  });

  it("ends a workflow bot step that hit the step cap as completed, with no continuation and no second turn", () => {
    const { rows, host } = endRoot(plainRootResult(CAPPED));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: "step-1", status: "completed", result: "half" });
    expect(rows[0]).not.toHaveProperty("continuation");
    expect(host.run).not.toHaveBeenCalled();
  });

  it("ends a failed capped step as failed, never as continued", () => {
    const { rows, host } = endRoot(plainRootResult({ ...CAPPED, ok: false, text: "stopped" }));
    expect(rows[0]).toMatchObject({ id: "step-1", status: "failed" });
    expect(rows[0]).not.toHaveProperty("continuation");
    expect(host.run).not.toHaveBeenCalled();
  });

  it("shows what the full result would do: the same cap ends the root queued for a second run", () => {
    const { rows } = endRoot({ ok: true, text: "half", cap: CAPPED.cap! });
    expect(rows[0]).toMatchObject({ id: "step-1", status: "queued", continuation: { handoffPath: "/handoffs/1.md" } });
  });
});
