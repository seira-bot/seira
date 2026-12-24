// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import type { Message } from "@/state/store";
import type { SubagentGroupField, SubagentGroupTaskView, SubagentGroupView } from "../../shared/subagent-group";

const f = vi.hoisted(() => ({
  calls: [] as Array<{ path: string; body?: unknown }>,
  answer: (async () => { throw new Error("not set"); }) as (path: string, body?: unknown) => Promise<unknown>,
  dispatch: vi.fn(),
}));
vi.mock("@/state/store", async () => {
  const { ApiError } = await import("@/state/api");
  const instances = [{ instanceId: "claude", displayName: "Claude", models: { default: "opus", options: [{ id: "opus", label: "Opus" }] } }];
  return {
    ApiError, useStore: () => ({ state: { instances }, dispatch: f.dispatch }),
    api: (path: string, init?: { body?: string }) => { const body = init?.body === undefined ? undefined : JSON.parse(init.body); f.calls.push({ path, body }); return f.answer(path, body); },
  };
});
const { RichMessageRow, richRowKind } = await import("./RichMessageRow");
const { ApiError } = await import("@/state/api");

type Line = NonNullable<SubagentGroupField["subagentGroup"]>;
const AT = "/api/subagent-groups/g1";
const task = (id: string, more: Partial<SubagentGroupTaskView> = {}): SubagentGroupTaskView => ({
  id, title: `Task ${id}`, instructions: `Do ${id}.`, job: "research", access: "none", writes: [], after: [], selection: { instanceId: "claude", model: "opus" }, approvalMode: "ask", skipped: [], status: "queued", ...more,
});
const plan = (more: Partial<SubagentGroupView> = {}): SubagentGroupView => ({
  id: "g1", botId: "b", threadId: "t", phase: "proposed", digest: "d1", limits: { group: 3, taskMs: 3_600_000, groupMs: 14_400_000 }, createdAt: 1, tasks: [task("a"), task("b", { after: ["a"] })], may: { approve: true, stop: true }, ...more,
});
const line = (phase: Line["phase"], more: Partial<Line> = {}): Message =>
  ({ id: "m", role: "bot", kind: "text", at: 0, text: "Plain words.", subagentGroup: { id: "g1", phase, tasks: { total: 2, queued: 2, running: 0, completed: 0 }, ...more } });
const refused = (reason: string, more: object = {}, status = 409) => new ApiError("refused", status, { error: "refused", reason, ...more });

let host: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  f.calls = []; f.dispatch.mockClear();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const show = (message: Message) => act(async () => { root.render(createElement(RichMessageRow, { botId: "b", botName: "Scout", threadId: "t", message })); });
const button = (name: string) => [...host.querySelectorAll("button")].find((one) => (one.getAttribute("aria-label") ?? one.textContent) === name);
const click = (name: string) => act(async () => { button(name)!.click(); });
const words = () => host.textContent ?? "";
const posts = () => f.calls.filter(({ body }) => body !== undefined);
const row = (id: string) => host.querySelector(`[data-helper-task="${id}"]`)!;

it("shows the whole plan: the model, the files, what a task waits for and why a choice was not used", async () => {
  f.answer = async () => plan({ tasks: [
    task("a", { access: "write", writes: ["src/", "a.md"], approvalMode: "full", skipped: [{ provider: "claude", model: "opus", reason: "signed_out" }] }),
    task("b", { after: ["a"], access: "read", selection: { instanceId: "gone", model: "m1", effort: "high" } }),
  ] });
  expect(richRowKind(line("proposed"))).toBe("widget");
  await show(line("proposed"));
  expect(host.querySelector('[role="status"]')!.textContent).toBe("2 tasks are proposed. Nothing runs until you approve them.");
  expect(words()).toContain("Up to 3 at once. Each task stops after 60 minutes, and all of them after 240 minutes.");
  expect(row("a").textContent).toContain("Claude · Opus");
  expect(row("a").textContent).toContain("Changes files: src/, a.md · Full access");
  expect(row("a").textContent).toContain("Not Claude · Opus: its provider is signed out");
  expect(row("b").textContent).toContain("gone · m1 · High effort");
  expect(row("b").textContent).toContain("Reads files of this chat");
  expect(row("b").textContent).toContain("Waits for: Task a");
  expect(words()).not.toContain("Do a.");
  await click("Instructions of Task a");
  expect(button("Instructions of Task a")!.getAttribute("aria-expanded")).toBe("true");
  expect(row("a").textContent).toContain("Do a.");
});

it("approves the plan that is shown once, however often the button is pressed", async () => {
  let approve!: (view: SubagentGroupView) => void;
  f.answer = (_path, body) => (body === undefined ? Promise.resolve(plan()) : new Promise((done) => { approve = done as never; }));
  await show(line("proposed"));
  const approval = button("Approve and run")!;
  await act(async () => { approval.click(); approval.click(); });
  expect(approval.disabled).toBe(true);
  await act(async () => { approve(plan({ phase: "running", tasks: [task("a", { status: "running" }), task("b", { after: ["a"] })], may: { approve: false, stop: true } })); });
  expect(posts()).toEqual([{ path: `${AT}/approve`, body: { digest: "d1" } }]);
  expect(button("Approve and run")).toBeUndefined();
  expect(host.querySelector('[role="status"]')!.textContent).toBe("Working: 0 of 2 done");
  expect(button("Stop all")).toBeDefined();
});

it("shows a plan that changed, says that nothing started, and approves the new one only after another press", async () => {
  let now = plan();
  f.answer = async (_path, body) => { if (body && (body as { digest: string }).digest !== now.digest) throw refused("plan_changed"); return body ? plan({ ...now, phase: "running" }) : now; };
  await show(line("proposed"));
  now = plan({ digest: "d2", tasks: [task("a", { title: "Another task" })] });
  await click("Approve and run");
  expect(host.querySelector('[role="alert"]')!.textContent).toBe("The plan changed, so nothing started. Look at it again before you approve it.");
  expect(words()).toContain("Another task");
  expect(posts()).toHaveLength(1);
  await click("Approve and run");
  expect(posts().at(-1)).toEqual({ path: `${AT}/approve`, body: { digest: "d2" } });
});

it("names the task whose provider changed, and offers no approval that can't work", async () => {
  f.answer = async (_path, body) => { if (body) throw refused("provider_changed", { tasks: [{ taskId: "b", reason: "account_changed" }] }); return plan(); };
  await show(line("proposed"));
  await click("Approve and run");
  expect(host.querySelector('[role="alert"]')!.textContent).toContain("Ask the bot to propose it again.");
  expect(row("a").textContent).not.toContain("another account");
  expect(row("b").textContent).toContain("Its AI provider now uses another account or address.");
  expect(button("Approve and run")).toBeUndefined();
  expect(button("Don't run")).toBeDefined();
});

it("stops one task or all of them, and says who may when the server refuses", async () => {
  const running = plan({ phase: "running", tasks: [task("a", { status: "running" }), task("b", { status: "completed" }), task("c")], may: { approve: false, stop: true } });
  f.answer = async () => running;
  await show(line("running", { tasks: { total: 3, queued: 1, running: 1, completed: 1 } }));
  expect([button("Stop Task a"), button("Stop Task b"), button("Stop Task c")].map(Boolean)).toEqual([true, false, true]);
  f.answer = async (_path, body) => (body ? { ...running, tasks: [task("a", { status: "cancelled" }), ...running.tasks.slice(1)] } : running);
  await click("Stop Task a");
  expect(posts()).toEqual([{ path: `${AT}/stop`, body: { taskId: "a" } }]);
  expect(row("a").textContent).toContain("Stopped");
  expect(button("Stop Task a")).toBeUndefined();
  f.answer = async (_path, body) => { if (body) throw refused("not_yours", {}, 403); return running; };
  await click("Stop all");
  expect(posts().at(-1)!.body).toEqual({});
  expect(host.querySelector('[role="alert"]')!.textContent).toBe("Only the person who approved these helper tasks, or an admin, can stop them.");
});

it("keeps what was done next to a failure, says why a later task did not start, and leads to the results", async () => {
  f.answer = async () => plan({ phase: "done", may: { approve: false, stop: false }, tasks: [
    task("a", { status: "completed", outcome: "done", text: "Found." }), task("b", { status: "failed", outcome: "provider_error", text: "out of credit" }), task("c", { status: "skipped", skippedFor: "b", after: ["b"] }), task("d", { status: "failed", outcome: "expired" }),
  ] });
  const over = { tasks: { total: 4, queued: 0, running: 0, completed: 1 } };
  await show(line("done", over));
  expect(host.querySelector('[role="status"]')!.textContent).toBe("Finished: 1 of 4 done");
  expect(["a", "b", "c", "d"].map((id) => row(id).getAttribute("data-status"))).toEqual(["completed", "failed", "skipped", "failed"]);
  expect(row("a").textContent).toContain("Done");
  expect(row("b").textContent).toContain("out of credit");
  expect(row("c").textContent).toContain("“Task b” did not finish, so this one did not start.");
  expect(row("d").textContent).toContain("It took too long, so it was stopped.");
  expect(button("Open results")).toBeUndefined();
  await show(line("done", { ...over, reportId: "m9" }));
  await click("Open results");
  expect(f.dispatch).toHaveBeenCalledWith({ type: "focusMessage", threadId: "t", messageId: "m9" });
});

it("shows the running tasks after a reload, follows the line, and never goes back to an older answer", async () => {
  const at = (status: "running" | "completed") => plan({ phase: "running", tasks: [task("a", { status }), task("b")], may: { approve: false, stop: true } });
  const waiting: Array<(view: SubagentGroupView) => void> = [];
  f.answer = () => new Promise((done) => { waiting.push(done as never); });
  await show(line("running", { tasks: { total: 2, queued: 1, running: 1, completed: 0 } }));
  expect(words()).toContain("Working: 0 of 2 done");
  await show(line("running", { tasks: { total: 2, queued: 1, running: 0, completed: 1 } }));
  await act(async () => { waiting[1]!(at("completed")); });
  await act(async () => { waiting[0]!(at("running")); });
  expect(row("a").getAttribute("data-status")).toBe("completed");
  expect(words()).toContain("Working: 1 of 2 done");
});

it("leads to the setting when the person has not allowed a model", async () => {
  f.answer = async () => plan({ tasks: [task("a", { skipped: [{ model: "gpt", reason: "not_approved" }] })] });
  await show(line("proposed", { tasks: { total: 1, queued: 1, running: 0, completed: 0 } }));
  expect(words()).toContain("Not gpt: you haven't allowed it for helper tasks");
  await click("Choose models");
  expect(f.dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "bots", anchor: "helper-models" });
});

it("offers someone else nothing to press, and a withdrawn plan neither", async () => {
  f.answer = async () => plan({ may: { approve: false, stop: false } });
  await show(line("proposed"));
  expect(words()).toContain("They wait for the person who opened this chat.");
  expect(host.querySelectorAll("button:not([aria-expanded])")).toHaveLength(0);
  f.answer = async () => plan({ phase: "withdrawn", may: { approve: false, stop: false } });
  await show(line("withdrawn"));
  expect(words()).toContain("Not run. Nothing was started.");
  expect(host.querySelectorAll("button:not([aria-expanded])")).toHaveLength(0);
});

it("can load the plan again after a failure, and says when the tasks are gone", async () => {
  f.answer = async () => { throw new TypeError("Failed to fetch"); };
  await show(line("proposed"));
  expect(words()).toContain("Couldn't load these helper tasks.");
  expect(button("Approve and run")).toBeUndefined();
  f.answer = async () => plan();
  await click("Try again");
  expect(button("Approve and run")).toBeDefined();
  f.answer = async () => { throw refused("", {}, 404); };
  await click("Approve and run");
  expect(host.querySelector('[role="alert"]')!.textContent).toBe("These helper tasks are gone.");
  expect(button("Approve and run")).toBeUndefined();
});
