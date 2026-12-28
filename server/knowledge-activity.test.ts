import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createKnowledgeActivity, type KnowledgeActivityEvent } from "./knowledge-activity.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const event: KnowledgeActivityEvent = {
  botId: "one", threadId: "alpha", turnId: "run", at: "2026-08-07T10:00:00.000Z",
  id: "host-only-id", revision: "host-only-revision", name: "agenda", source: "project", selection: "command", status: "selected",
};
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "seira-activity-")); });
afterEach(async () => { await removeTempDir(dir); });

it("recomputes the turn time, contents, order and limit from only accessible observations after restart", () => {
  const history = createKnowledgeActivity(dir);
  history.record({ ...event, id: "hidden", name: "hidden", at: "2026-08-07T08:00:00.000Z" });
  history.record(event);
  const receipt = { ...event, status: "delivered" as const, prompt: "private-marker", path: "private-marker" };
  history.record(receipt);
  history.record({ ...event, selection: "automatic", status: "read" });
  history.record({ ...event, revision: "stale", status: "failed", reason: "changed" });
  history.record({ ...event, id: "hidden", name: "hidden", turnId: "hidden-turn", at: "2026-08-07T13:00:00.000Z" });
  const reopened = createKnowledgeActivity(dir);
  const allowed = new Set([event.revision]);
  const read = () => reopened.read("one", ["alpha"], 1, (item) => item.id === event.id && allowed.has(item.revision));
  expect(read()).toEqual([{
    at: event.at, threadId: "alpha", turnId: "run",
    skills: [{ name: "agenda", source: "project", selection: "command", status: "delivered" }],
  }]);
  allowed.clear();
  expect(read()).toEqual([]);
});

it("groups instructions with their provider run even when tool calls straddle dispatch acknowledgement", () => {
  const history = createKnowledgeActivity(dir);
  history.record(event);
  history.bindTurn("alpha", event.turnId, "provider-run");
  history.record({ ...event, status: "delivered" });
  history.record({ ...event, id: "read", selection: "automatic", name: "references", status: "read" });
  history.bindTurn("beta", event.turnId, "other-provider-run");
  history.record({ ...event, threadId: "beta", selection: "automatic", status: "read" });
  const turns = createKnowledgeActivity(dir).read("one", ["alpha", "beta"], 10, () => true);
  expect(turns.map((turn) => [turn.turnId, turn.skills.map((skill) => skill.status)])).toEqual([
    ["provider-run", ["delivered", "read"]], ["other-provider-run", ["read"]],
  ]);
});

it("keeps namesakes and equivalent turn IDs separate and never promotes a read into a successful run", () => {
  const history = createKnowledgeActivity(dir);
  history.record({ ...event, selection: "automatic", status: "read" });
  history.record({ ...event, source: "library", id: "second", status: "failed", reason: "rejected" });
  history.record({ ...event, source: "library", id: "second", selection: "automatic", status: "read" });
  history.record({ ...event, threadId: "beta", status: "unknown", reason: "interrupted" });
  history.record({ ...event, botId: "other", id: "third", name: "another" });
  const read = history.read("one", ["alpha", "beta"], 10, () => true);
  expect(read.map((turn) => [turn.threadId, turn.skills.map((skill) => [skill.source, skill.status, skill.reason])])).toEqual([
    ["alpha", [["project", "read", undefined], ["library", "failed", "rejected"]]],
    ["beta", [["project", "unknown", "interrupted"]]],
  ]);
  expect(history.read("one", ["beta"], 10, () => true)).toEqual([read[1]]);
});
