// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import type { Message } from "@/state/store";
import type { SubagentGroupChangesView, SubagentGroupField, SubagentGroupTaskView, SubagentGroupView } from "../../shared/subagent-group";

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
  expect(row("a").textContent).toContain("Reads a copy of this chat's folder and changes these files in it: src/, a.md");
  expect([...row("a").querySelectorAll("p > bdi")].map((one) => one.textContent)).toEqual(["Task a", "src/", "a.md"]);
  expect(row("a").textContent).toContain("Full access");
  expect(words()).toContain("Your own files stay as they are while the tasks run. When all of them are over, you choose here");
  expect(words()).toContain("A helper may also search the web");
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

it("says when a task may change any file, and says nothing of a copy when no task changes files", async () => {
  f.answer = async () => plan({ tasks: [task("a", { access: "write", writes: ["."] })] });
  await show(line("proposed"));
  expect(row("a").textContent).toContain("may change any file in it");
  f.answer = async () => plan({ phase: "running" });
  await show(line("running"));
  expect(words()).not.toContain("Your own files stay as they are");
});

const changes = (more: Partial<SubagentGroupChangesView> = {}): SubagentGroupChangesView => ({ state: "kept", files: 4, until: 1_800_000_000_000, list: [{ path: "src/a.ts", change: "changed" }, { path: "src/b.ts", change: "added" }, { path: ".gitattributes", change: "added", blocked: "git" }, { path: "src/run.sh", change: "changed", runs: true }], ...more });
const over = (one: SubagentGroupChangesView, may = true) => plan({ phase: "done", may: { approve: false, stop: false, changes: may }, tasks: [task("a", { status: "completed", access: "write", writes: ["."], changes: one }), task("b", { status: "completed" })] });
const finished = (more: Partial<Line> = {}) => line("done", { tasks: { total: 2, queued: 0, running: 0, completed: 2 }, kept: 1, ...more });

it("shows the files that a task changed, and brings them in once the person says so", async () => {
  f.answer = async (_path, body) => over(changes(body ? { state: "brought", list: undefined, until: undefined, skipped: { files: 3, paths: [".gitattributes", "link"] } } : {}));
  await show(finished());
  expect(row("a").textContent).toContain("4 changed files");
  expect(row("a").textContent, "before the list is opened").toContain("These files can't be brought in:.gitattributes Not brought in: its name starts with .git.");
  expect(row("a").textContent).toContain("These files can be started as programs once they are in the folder:src/run.sh");
  expect(row("a").textContent).toContain("Not in the folder yet. The changes are kept until ");
  expect(words()).not.toContain("src/a.ts");
  await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="Files that Task a changed"]')!.click(); });
  expect([...row("a").querySelectorAll('ul[aria-label="Files that Task a changed"] li')].map((one) => one.textContent)).toEqual(["src/a.ts changed", "src/b.ts new", ".gitattributes new", "src/run.sh changed"]);
  await click("Bring the changes of Task a into the folder");
  expect(posts()).toEqual([{ path: `${AT}/bring`, body: { taskId: "a" } }]);
  expect(row("a").textContent).toContain("The changes are in this chat's folder.These files were not brought in:.gitattributeslinkand 1 more");
  expect(button("Discard the changes of Task a")).toBeUndefined();
});

it("discards the changes of a task", async () => {
  f.answer = async (_path, body) => over(changes(body ? { state: "discarded", list: undefined } : {}));
  await show(finished());
  await click("Discard the changes of Task a");
  expect(posts()).toEqual([{ path: `${AT}/discard`, body: { taskId: "a" } }]);
  expect(row("a").textContent).toContain("The changes were discarded.");
});

it("names the files that changed in the folder, says that nothing was written, and leaves the choice", async () => {
  f.answer = async (_path, body) => { if (body) throw refused("conflict", { files: ["src/a.ts"] }); return over(changes()); };
  await show(finished());
  await click("Bring the changes of Task a into the folder");
  expect(row("a").querySelector('[role="alert"]')!.textContent).toBe("Nothing was changed. These files are not as they were when the copy was made, so your version stays:src/a.ts");
  expect(row("b").querySelector('[role="alert"]')).toBeNull();
  expect(button("Discard the changes of Task a")).toBeDefined();
  f.answer = async (_path, body) => { if (body) throw refused("not_yours", {}, 403); return over(changes()); };
  await click("Discard the changes of Task a");
  expect(host.querySelector('[role="alert"]')!.textContent).toBe("Only the person who approved these helper tasks can bring in or discard their changes.");
});

it("says which files are still changed after a try that went wrong, and what a cut one can have left", async () => {
  f.answer = async (_path, body) => { if (body) throw refused("partly", { files: ["src/a.ts"] }); return over(changes({ cut: true, left: { files: 1, paths: ["src/b.ts"] } })); };
  await show(finished());
  expect(row("a").textContent).toContain("so some of them can be in the folder already.");
  expect(row("a").textContent).not.toContain("Not in the folder yet");
  expect(row("a").textContent).toMatch(/Seira did not put these files back .*:src\/b\.ts/);
  await click("Discard the changes of Task a");
  expect(row("a").querySelector('[role="alert"]')!.textContent).toBe("That didn't work, and these files could not be put back as they were. Seira keeps your earlier versions. Try again to put them back:src/a.ts");
  expect(row("a").textContent).not.toContain("The changes were discarded.");
});

it("offers no choice to someone else, while tasks run, in a forked chat, nor to bring in what never is", async () => {
  const choices = () => [...host.querySelectorAll("button")].map((one) => one.textContent).filter((text) => /Bring|Discard/.test(text ?? ""));
  f.answer = async () => over(changes(), false);
  await show(finished());
  expect([choices(), row("a").textContent!.includes("4 changed files")]).toEqual([[], true]);
  f.answer = async () => ({ ...over(changes()), threadId: "first" });
  await show(finished({ kept: 2 }));
  expect(choices()).toEqual([]);
  f.answer = async () => over(changes({ files: 1, list: [{ path: "l", change: "added", blocked: "link" }] }));
  await show(finished({ kept: 3 }));
  expect(choices()).toEqual(["Discard changes"]);
});

it("says what became of changes that are not kept, and asks again when they were decided on elsewhere", async () => {
  f.answer = async () => over(changes());
  await show(finished());
  f.answer = async () => over({ state: "gone", files: 3 });
  await show(finished({ kept: undefined }));
  expect(row("a").textContent).toContain("The changes are not kept any more.");
  f.answer = async () => over({ state: "not_kept", files: 2000 });
  await show(finished({ kept: 5 }));
  expect(row("a").textContent).toContain("It changed more than Seira can keep");
  f.answer = async () => over({ state: "no_room", files: 1, ignored: 2 });
  await show(finished({ kept: 6 }));
  expect(row("a").textContent).toContain("Other changes that wait took all the room, so only its result remains.2 files or folders were left out, because the folder's .gitignore covers them.");
  f.answer = async () => over({ state: "undoing", files: 1 });
  await show(finished({ kept: 8 }));
  expect(row("a").textContent).toContain("some of them can still be in the folder");
  f.answer = async () => over({ state: "ignored", files: 1 });
  await show(finished({ kept: 7 }));
  expect(row("a").textContent).toContain("The folder's .gitignore covers everything that it made");
});

it("offers no approval once the line says that the tasks are over, whatever an older answer says", async () => {
  f.answer = async () => plan();
  await show(line("proposed"));
  f.answer = () => new Promise(() => {});
  await show(line("done", { tasks: { total: 2, queued: 0, running: 0, completed: 2 } }));
  expect(words()).toContain("Finished: 2 of 2 done");
  expect(host.querySelectorAll("button:not([aria-expanded])")).toHaveLength(0);
});

it("offers nothing to press in a chat that was forked from the one where the tasks run", async () => {
  f.answer = async () => plan({ threadId: "first" });
  await show(line("proposed"));
  expect(words()).toContain("These helper tasks belong to the chat that this one was made from.");
  expect(host.querySelectorAll("button:not([aria-expanded])")).toHaveLength(0);
  f.answer = async () => plan({ threadId: "first", phase: "done" });
  await show(line("done", { reportId: "m9" }));
  expect(words()).toContain("These helper tasks belong to the chat");
  expect(host.querySelectorAll("button:not([aria-expanded])")).toHaveLength(0);
});

it("says that a plan can't be read, without a retry that can't help", async () => {
  f.answer = async () => { throw refused("unreadable"); };
  await show(line("running"));
  expect(words()).toContain("This version of Seira can't read these helper tasks.");
  expect(button("Try again")).toBeUndefined();
});

it("leads to the setting only when a model is no longer allowed", async () => {
  const over = { tasks: { total: 1, queued: 0, running: 0, completed: 0 } };
  const failed = (outcome: string) => async () => plan({ phase: "done", may: { approve: false, stop: false }, tasks: [task("a", { status: "failed", outcome, text: "Not started." })] });
  f.answer = failed("refused");
  await show(line("running", over));
  expect(button("Choose models")).toBeUndefined();
  f.answer = failed("model_not_allowed");
  await show(line("done", over));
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

const running = (more: Partial<SubagentGroupTaskView> = {}, view: Partial<SubagentGroupView> = {}) =>
  plan({ phase: "running", tasks: [task("a", { status: "running", takesMessages: true, ...more }), task("b")], may: { approve: false, stop: true, message: true }, ...view });
const completed = (more: Partial<SubagentGroupTaskView> = {}) =>
  plan({ phase: "done", tasks: [task("a", { status: "completed", text: "Found it.", ...more }), task("b", { status: "failed", outcome: "expired" })], may: { approve: false, stop: false, followUp: true } });
const box = () => host.querySelector("textarea")!;
const type = (text: string) => act(async () => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box(), text); box().dispatchEvent(new Event("input", { bubbles: true })); });
const key = (name: string, more: KeyboardEventInit = {}) => act(async () => { box().dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...more })); });
const frame = () => act(async () => { await new Promise((next) => requestAnimationFrame(next)); });

it("writes to a task that works, with the keyboard alone, and keeps the words when that fails", async () => {
  f.answer = async () => running();
  await show(line("running"));
  expect(button("Write to Task b"), "a task that waits").toBeUndefined();
  await click("Write to Task a");
  await frame();
  expect(document.activeElement).toBe(box());
  await key("Enter");
  expect(posts(), "nothing was typed").toEqual([]);
  await type("Only page one.");
  await key("Escape");
  await frame();
  expect([host.querySelector("textarea"), document.activeElement]).toEqual([null, button("Write to Task a")]);
  await click("Write to Task a");
  expect(box().value).toBe("Only page one.");
  f.answer = async (_path, body) => { if (body) throw refused("not_taken"); return running(); };
  await key("Enter", { shiftKey: true });
  expect(posts()).toEqual([]);
  await key("Enter");
  expect(posts()).toEqual([{ path: `${AT}/message`, body: { taskId: "a", text: "Only page one." } }]);
  expect(host.querySelector('[role="alert"]')!.textContent).toBe("The AI provider didn't take your message. Try again in a moment.");
  expect(box().value).toBe("Only page one.");
  f.answer = async (_path, body) => { if (body) throw new TypeError("Failed to fetch"); return running(); };
  await key("Enter");
  expect(host.querySelector('[role="alert"]')!.textContent).toContain("Seira can't tell whether the helper got your message.");
  f.answer = async () => running({ messages: ["Only page one."] });
  await key("Enter");
  await frame();
  expect(row("a").textContent).toContain("Written while it worked:Only page one.");
  expect(row("a").querySelector('[role="status"]')!.textContent).toBe("Sent to the helper.");
  expect(document.activeElement).toBe(button("Write to Task a"));
});

it("says that an AI provider takes no message, and offers nobody else a way to write", async () => {
  f.answer = async () => running({ takesMessages: false });
  await show(line("running"));
  expect(row("a").textContent).toContain("Its AI provider takes no messages while it works.");
  expect(button("Write to Task a")).toBeUndefined();
  f.answer = async () => running({}, { may: { approve: false, stop: true } });
  await show(line("running", { tasks: { total: 2, queued: 0, running: 1, completed: 1 } }));
  expect(button("Write to Task a")).toBeUndefined();
  expect(words()).not.toContain("takes no messages");
  f.answer = async () => running({}, { threadId: "other" });
  await show(line("running", { tasks: { total: 2, queued: 0, running: 2, completed: 0 } }));
  expect(button("Write to Task a"), "in a chat made from another").toBeUndefined();
});

it("asks for a plan to go on from a task that is done, with less file access at most, and leads to it", async () => {
  const over = completed({ job: "write", access: "write", writes: ["src/"], approvalMode: "full" });
  f.answer = async () => over;
  await show(line("done"));
  expect(button("Follow up on Task b"), "a task that failed").toBeUndefined();
  await click("Follow up on Task a");
  expect([...host.querySelectorAll("option")].map((one) => one.value)).toEqual(["write", "read", "none"]);
  await type("Now the tests.");
  f.answer = async (_path, body) => { if (body) throw refused("not_possible", { problem: "signed_out" }); return over; };
  await click("Make the plan");
  expect(host.querySelector('[role="alert"]')!.textContent).toBe("This task can't be followed up now: its provider is signed out.");
  const access = host.querySelector("select")!;
  await act(async () => { access.value = "read"; access.dispatchEvent(new Event("change", { bubbles: true })); });
  f.answer = async () => ({ ...over, followUp: { groupId: "g2", messageId: "m2" } });
  await click("Make the plan");
  await frame();
  expect(posts().at(-1)).toEqual({ path: `${AT}/follow-up`, body: { taskId: "a", text: "Now the tests.", access: "read" } });
  expect(document.activeElement).toBe(button("Show the plan"));
  await click("Show the plan");
  expect(f.dispatch).toHaveBeenCalledWith({ type: "focusMessage", threadId: "t", messageId: "m2" });
});

it("keeps what was typed when the task ends meanwhile, and shows in the plan all that the helper gets", async () => {
  f.answer = async () => running();
  await show(line("running"));
  await click("Write to Task a");
  await type("And the tests.");
  f.answer = async () => completed();
  await show(line("done"));
  expect(box().value).toBe("And the tests.");
  expect(button("Make the plan")).toBeDefined();
  f.answer = async () => plan({ tasks: [task("a", { earlier: [{ instructions: "Read it.", messages: ["Page one."], result: "It says hi." }] })] });
  await show({ ...line("proposed"), id: "m2", subagentGroup: { ...line("proposed").subagentGroup!, id: "g2" } });
  await click("Instructions of Task a");
  expect(row("a").textContent).toContain("A follow-up. The helper also gets the instructions and the result of the earlier task.");
  for (const text of ["Do a.", "Earlier instructions:Read it.", "Page one.", "Earlier result:It says hi."]) expect(row("a").textContent).toContain(text);
});

it("stops a task while a message to it is on its way, and writes to another one meanwhile", async () => {
  const both = running({}, { tasks: [task("a", { status: "running", takesMessages: true }), task("b", { status: "running", takesMessages: true })] });
  const stopped = { ...both, tasks: [task("a", { status: "cancelled" }), both.tasks[1]!] };
  const arrive: Array<() => void> = [];
  let now = both;
  f.answer = async (path, body) => {
    if (path.endsWith("/message")) { const old = now; await new Promise<void>((next) => { arrive.push(next); }); return old; }
    if (body) now = stopped;
    return now;
  };
  await show(line("running", { tasks: { total: 2, queued: 0, running: 2, completed: 0 } }));
  await click("Write to Task a");
  await type("Only page one.");
  // Both keys come before the card is drawn again.
  await act(async () => { for (let press = 0; press < 2; press += 1) box().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
  expect(posts(), "one at a time for each task").toHaveLength(1);
  expect(box().readOnly).toBe(true);
  expect([button("Write to Task b")!.disabled, button("Stop Task a")!.disabled, button("Stop all")!.disabled]).toEqual([false, false, false]);
  await click("Stop Task a");
  expect(posts().at(-1)).toEqual({ path: `${AT}/stop`, body: { taskId: "a" } });
  expect(row("a").textContent).toContain("Stopped");
  now = { ...stopped, tasks: [task("a", { status: "cancelled", messages: ["Only page one."] }), both.tasks[1]!] };
  await act(async () => { arrive[0]!(); });
  expect(row("a").textContent, "the older answer comes last").toContain("Stopped");
  expect(row("a").textContent).toContain("Written while it worked:Only page one.");
});

it("keeps what was typed in view when the task ends without a result, with nothing left to send", async () => {
  f.answer = async () => running();
  await show(line("running"));
  await click("Write to Task a");
  await type("And the tests.");
  f.answer = async () => plan({ phase: "done", tasks: [task("a", { status: "failed", outcome: "expired" }), task("b", { status: "completed" })], may: { approve: false, stop: false, followUp: true } });
  await show(line("done"));
  expect([box().value, box().readOnly, button("Send")!.disabled]).toEqual(["And the tests.", true, true]);
  expect(row("a").querySelector('form [role="status"]')!.textContent).toBe("This task ended, so nothing more can be sent to it. You can still copy your text.");
  await key("Enter");
  expect(posts()).toEqual([]);
  await click("Cancel");
  await frame();
  expect([host.querySelector("textarea"), button("Write to Task a")]).toEqual([null, undefined]);
});

it("can't tell whether a message arrived when a proxy answers for Seira, and says so of nothing else", async () => {
  f.answer = async (_path, body) => { if (body) throw new ApiError("Bad gateway", 502); return running(); };
  await show(line("running"));
  await click("Write to Task a");
  await type("Only page one.");
  const alert = () => host.querySelector('[role="alert"]')!.textContent;
  await key("Enter");
  expect(alert()).toContain("Seira can't tell whether the helper got your message.");
  await click("Stop Task a");
  expect(alert()).not.toContain("can't tell");
  f.answer = async (_path, body) => { if (body) throw refused("spend_cap"); return running(); };
  await key("Enter");
  expect(alert()).toBe("A spending limit is reached or couldn't be checked, so your message was not sent.");
});

it("says before a follow-up that the changes of the task are not in the folder yet, and only while they wait", async () => {
  const files: Partial<SubagentGroupTaskView> = { job: "write", access: "write", writes: ["src/"] }, hint = "The changes of this task are not in the folder yet.";
  f.answer = async () => completed({ ...files, changes: changes() });
  await show(line("done"));
  await click("Follow up on Task a");
  expect(row("a").querySelector("form")!.textContent).toContain(hint);
  f.answer = async () => completed({ ...files, changes: changes({ state: "brought" }) });
  await show(line("done", { tasks: { total: 2, queued: 0, running: 0, completed: 2 } }));
  expect(row("a").querySelector("form")!.textContent).not.toContain(hint);
});
