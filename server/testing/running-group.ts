// Subagent groups for a test of a whole server. Nothing in the app starts a group yet, so a test writes one into the
// server's database as a group that already runs: it stays there until the server looks at it, and shows how it ended.
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { ModelGrant, PlannedTask } from "../subagent-groups/plan.ts";
import { groupStore, planDigest, type SubagentGroup } from "../subagent-groups/store.ts";
import { BINDING } from "./provider-binding.ts";

export function runningGroups(dataDir: () => string) {
  function groups<T>(use: (store: ReturnType<typeof groupStore>) => T): T {
    const db = new DatabaseSync(join(dataDir(), "runtime.db"));
    try { db.exec("PRAGMA busy_timeout = 5000"); return use(groupStore(db, (run) => run())); } finally { db.close(); }
  }
  /** What the server says that this provider reaches, once a first group has made it look. */
  const reached = (store: ReturnType<typeof groupStore>, plan: Pick<PlannedTask, "selection">) => {
    const record = store.providers.get(plan.selection);
    return record ? { endpoint: record.endpoint.id, account: record.account.id } : BINDING;
  };
  /** With `allows` null, what this person chose in the server stays as it is. */
  function running(chat: SubagentGroup["chat"], approvedBy: string, more: Partial<PlannedTask> = {}, allows: ModelGrant[] | null = [{ instanceId: "claude" }]): string {
    const plan: Omit<PlannedTask, "provider"> = { id: "a", title: "Task a", instructions: "Look.", job: "research", access: "none", writes: [], after: [], selection: { instanceId: "claude", model: "not-offered" }, approvalMode: "ask", skipped: [], ...more };
    const limits = { group: 1, taskMs: 3_600_000, groupMs: 3_600_000 }, now = Date.now(), id = randomUUID();
    groups((store) => {
      const tasks: PlannedTask[] = [{ provider: reached(store, plan), ...plan }];
      if (allows) store.grants.set(approvedBy, allows);
      store.insert({ version: 1, id, chat, phase: "running", limits, digest: planDigest(tasks, limits), createdAt: now, approvedAt: now, approvedBy, deadlineAt: now + limits.groupMs, tasks: tasks.map((task) => ({ plan: task, status: "queued", starts: 0 })) });
    });
    return id;
  }
  /** A group whose one task is done and whose results are in the chat. */
  function finished(chat: SubagentGroup["chat"], approvedBy: string): string {
    const id = running(chat, approvedBy), finishedAt = Date.now();
    groups((store) => store.change(id, (group) => {
      Object.assign(group, { phase: "delivered", finishedAt, tasks: group.tasks.map(({ plan }) => ({ plan, status: "completed", outcome: "done", starts: 1, text: "Found.", finishedAt })) });
      return true;
    }));
    return id;
  }
  /** "running", "stopped", or "refused" when the server looked at it by itself: its model is not offered. */
  const outcome = (id: string) => { const group = groups((store) => store.get(id)); return group && group !== "unreadable" ? group.tasks[0]!.outcome ?? group.phase : group; };
  /** The server looks once by itself, when it has read its engines. Waits until that is over: the next look is an hour later. */
  async function firstLook(chat: SubagentGroup["chat"], approvedBy: string): Promise<void> {
    const seen = running(chat, approvedBy);
    for (let wait = 0; wait < 40 && outcome(seen) === "running"; wait += 1) await new Promise((next) => setTimeout(next, 250));
  }
  /** Waits until the server stops a group that `make` starts. `make` also has to make the server look at it, because an
   * idle server looks once an hour. One that it looked at first and refused says nothing, so the next takes its place. */
  async function stops(make: () => string, timeout = 40_000): Promise<void> {
    let id = make();
    for (const end = Date.now() + timeout; outcome(id) !== "stopped"; await new Promise((next) => setTimeout(next, 100))) {
      if (Date.now() > end) throw new Error(`the group was not stopped, it is ${String(outcome(id))}`);
      if (outcome(id) === "refused") id = make();
    }
  }
  const allowed = (person: string) => groups((store) => store.grants.get(person));
  return { running, finished, outcome, stops, firstLook, allowed };
}
