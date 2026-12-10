import { afterEach, describe, expect, it, vi } from "vitest";
import { changeDraftAttachmentPending, setDraft } from "@/lib/drafts";
import type { Action, AppState } from "./store";
import { createDraftThreads, noteNewThread, threadCameFrom, withDraftThreads } from "./draft-threads";

interface FakeTask { threadId: string; title: string; openedBy?: unknown; routineRunId?: string; shared?: boolean }
interface View { selectedId: string; activeView?: string; bots?: unknown[]; groups?: unknown[] }

const bot = (threadId: string, tasks: FakeTask[], messages: unknown[] = []) => ({ id: "ada", threadId, tasks, messages });
const room = (threadId: string, tasks: FakeTask[], messages: unknown[] = []) => ({ id: "room", threadId, tasks, messages, memberIds: [] });
const task = (threadId: string, extra: Partial<FakeTask> = {}): FakeTask => ({ threadId, title: "New thread", ...extra });
const said = [{ id: "m1", role: "user", kind: "text", text: "hello" }];

const started: { dispose(): void }[] = [];
afterEach(() => { for (const threads of started.splice(0)) threads.dispose(); });

function fixture(first: View) {
  const build = (view: View) => ({ activeView: "chat", bots: [], groups: [], ...view }) as unknown as AppState;
  let state = build(first);
  const listeners = new Set<() => void>();
  const dispatch = vi.fn<(action: Action) => void>();
  const host = {
    getState: () => state,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    dispatch,
  };
  const threads = createDraftThreads(host);
  started.push(threads);
  const show = (view: View) => { state = build(view); for (const listener of listeners) listener(); };
  const settle = () => Promise.resolve();
  return { threads, show, dispatch, settle };
}

const history = [task("old", { title: "Pricing test results" })];
const withDraft = (...extra: FakeTask[]) => [task("draft"), ...history, ...extra];

describe("a thread made with New thread", () => {
  afterEach(() => { setDraft(undefined, "bot:ada:draft", ""); setDraft(undefined, "group:room:draft", ""); });

  it("is deleted for a bot when the person goes back to another thread with nothing said or typed", async () => {
    const f = fixture({ selectedId: "ada", bots: [bot("old", history, said)] });
    noteNewThread({ type: "newTask", botId: "ada" }, "draft");
    f.show({ selectedId: "ada", bots: [bot("draft", withDraft())] });
    f.show({ selectedId: "ada", bots: [bot("old", withDraft(), said)] });
    await f.settle();
    expect(f.dispatch).toHaveBeenCalledWith({ type: "deleteTask", botId: "ada", threadId: "draft", ifEmpty: true });
  });

  it("is deleted for a room too, when the person opens another room", async () => {
    const f = fixture({ selectedId: "room", groups: [room("old", history, said), { ...room("other", []), id: "other" }] });
    noteNewThread({ type: "newGroupTask", groupId: "room" }, "draft");
    f.show({ selectedId: "room", groups: [room("draft", withDraft()), { ...room("other", []), id: "other" }] });
    f.show({ selectedId: "other", groups: [room("draft", withDraft()), { ...room("other", []), id: "other" }] });
    await f.settle();
    expect(f.dispatch).toHaveBeenCalledWith({ type: "deleteGroupTask", groupId: "room", threadId: "draft", ifEmpty: true });
  });

  it("is deleted when the person leaves the chat for another page", async () => {
    const f = fixture({ selectedId: "ada", bots: [bot("old", history, said)] });
    noteNewThread({ type: "newTask", botId: "ada" }, "draft");
    f.show({ selectedId: "ada", bots: [bot("draft", withDraft())] });
    f.show({ selectedId: "ada", activeView: "routines", bots: [bot("draft", withDraft())] });
    await f.settle();
    expect(f.dispatch).toHaveBeenCalledTimes(1);
  });

  it("is deleted when it still has the title that older versions gave an untitled thread", async () => {
    const f = fixture({ selectedId: "ada", bots: [bot("old", history, said)] });
    noteNewThread({ type: "newTask", botId: "ada" }, "draft");
    const legacy = [task("draft", { title: "New task" }), ...history];
    f.show({ selectedId: "ada", bots: [bot("draft", legacy)] });
    f.show({ selectedId: "ada", bots: [bot("old", legacy, said)] });
    await f.settle();
    expect(f.dispatch).toHaveBeenCalledTimes(1);
  });

  it("stays when a message was sent in it", async () => {
    const f = fixture({ selectedId: "ada", bots: [bot("old", history, said)] });
    noteNewThread({ type: "newTask", botId: "ada" }, "draft");
    f.show({ selectedId: "ada", bots: [bot("draft", withDraft())] });
    f.show({ selectedId: "ada", bots: [bot("draft", withDraft(), said)] });
    f.show({ selectedId: "ada", bots: [bot("old", withDraft(), said)] });
    await f.settle();
    expect(f.dispatch).not.toHaveBeenCalled();
  });

  it("stays when the composer holds text for it", async () => {
    const f = fixture({ selectedId: "ada", bots: [bot("old", history, said)] });
    noteNewThread({ type: "newTask", botId: "ada" }, "draft");
    f.show({ selectedId: "ada", bots: [bot("draft", withDraft())] });
    setDraft(undefined, "bot:ada:draft", "Remind me to");
    f.show({ selectedId: "ada", bots: [bot("old", withDraft(), said)] });
    await f.settle();
    expect(f.dispatch).not.toHaveBeenCalled();
  });

  it("stays when a bot or a routine started it, or other people can see it", async () => {
    for (const extra of [{ openedBy: { botId: "x", name: "X", at: 1 } }, { routineRunId: "run" }, { shared: true }]) {
      const f = fixture({ selectedId: "ada", bots: [bot("old", history, said)] });
      noteNewThread({ type: "newTask", botId: "ada" }, "draft");
      const started = [task("draft", extra), ...history];
      f.show({ selectedId: "ada", bots: [bot("draft", started)] });
      f.show({ selectedId: "ada", bots: [bot("old", started, said)] });
      await f.settle();
      expect(f.dispatch, JSON.stringify(extra)).not.toHaveBeenCalled();
    }
  });

  it("is only a thread this window made: opening an empty thread that was already there deletes nothing", async () => {
    const empty = [task("blank"), ...history];
    const f = fixture({ selectedId: "ada", bots: [bot("old", empty, said)] });
    f.show({ selectedId: "ada", bots: [bot("blank", empty)] });
    f.show({ selectedId: "ada", bots: [bot("old", empty, said)] });
    await f.settle();
    expect(f.dispatch).not.toHaveBeenCalled();
    const g = fixture({ selectedId: "ada", bots: [bot("old", empty, said)] });
    g.show({ selectedId: "ada", bots: [bot("draft", withDraft())] });
    g.show({ selectedId: "ada", bots: [bot("old", withDraft(), said)] });
    await g.settle();
    expect(g.dispatch).not.toHaveBeenCalled();
  });

  it("does not delete a thread the person continues from", async () => {
    const f = fixture({ selectedId: "ada", bots: [bot("old", history, said)] });
    noteNewThread({ type: "newTask", botId: "ada", continueFrom: "old" }, "draft");
    f.show({ selectedId: "ada", bots: [bot("draft", withDraft())] });
    f.show({ selectedId: "ada", bots: [bot("old", withDraft(), said)] });
    await f.settle();
    expect(f.dispatch).not.toHaveBeenCalled();
  });

  it("removes the oldest empty draft when the person asks for a new thread twice", async () => {
    const f = fixture({ selectedId: "ada", bots: [bot("old", history, said)] });
    noteNewThread({ type: "newTask", botId: "ada" }, "draft");
    f.show({ selectedId: "ada", bots: [bot("draft", withDraft())] });
    noteNewThread({ type: "newTask", botId: "ada" }, "draft2");
    f.show({ selectedId: "ada", bots: [bot("draft2", [task("draft2"), ...withDraft()])] });
    await f.settle();
    expect(f.dispatch).toHaveBeenCalledTimes(1);
    expect(f.dispatch).toHaveBeenCalledWith({ type: "deleteTask", botId: "ada", threadId: "draft", ifEmpty: true });
  });
});

describe("which thread counts as a draft", () => {
  afterEach(() => { for (const id of ["draft", "draft2", "other"]) setDraft(undefined, `bot:ada:${id}`, ""); changeDraftAttachmentPending("bot:ada:draft", false); });

  it("is the exact thread the server made, also with two requests in flight", async () => {
    const f = fixture({ selectedId: "ada", bots: [bot("old", history, said)] });
    noteNewThread({ type: "newTask", botId: "ada" }, "draft2");
    noteNewThread({ type: "newTask", botId: "ada" }, "draft");
    f.show({ selectedId: "ada", bots: [bot("draft", withDraft())] });
    f.show({ selectedId: "ada", bots: [bot("draft2", [task("draft2"), ...withDraft()])] });
    f.show({ selectedId: "ada", bots: [bot("old", [task("draft2"), ...withDraft()], said)] });
    await f.settle();
    expect(f.dispatch.mock.calls.map(([action]) => (action as { threadId: string }).threadId)).toEqual(["draft", "draft2"]);
  });

  it("is never a thread that opened from elsewhere in the same minute", async () => {
    const f = fixture({ selectedId: "ada", bots: [bot("old", history, said)] });
    noteNewThread({ type: "newTask", botId: "ada" }, "ghost");
    f.show({ selectedId: "ada", bots: [bot("other", [task("other"), ...withDraft()])] });
    f.show({ selectedId: "ada", bots: [bot("old", withDraft(), said)] });
    await f.settle();
    expect(f.dispatch).not.toHaveBeenCalled();
  });

  it("is nothing when the create request failed", async () => {
    const f = fixture({ selectedId: "ada", bots: [bot("old", history, said)] });
    noteNewThread({ type: "newTask", botId: "ada" }, undefined);
    f.show({ selectedId: "ada", bots: [bot("draft", withDraft())] });
    f.show({ selectedId: "ada", bots: [bot("old", withDraft(), said)] });
    await f.settle();
    expect(f.dispatch).not.toHaveBeenCalled();
  });

  it("is kept while an attachment is still uploading", async () => {
    const f = fixture({ selectedId: "ada", bots: [bot("old", history, said)] });
    noteNewThread({ type: "newTask", botId: "ada" }, "draft");
    f.show({ selectedId: "ada", bots: [bot("draft", withDraft())] });
    changeDraftAttachmentPending("bot:ada:draft", true);
    f.show({ selectedId: "ada", bots: [bot("old", withDraft(), said)] });
    await f.settle();
    expect(f.dispatch).not.toHaveBeenCalled();
  });

  it("is kept when a send started in it, whatever its late result", async () => {
    const f = fixture({ selectedId: "ada", bots: [bot("old", history, said)] });
    noteNewThread({ type: "newTask", botId: "ada" }, "draft");
    f.show({ selectedId: "ada", bots: [bot("draft", withDraft())] });
    f.threads.track({ type: "send", botId: "ada", text: "hi", threadId: "draft" });
    f.show({ selectedId: "ada", bots: [bot("old", withDraft(), said)] });
    await f.settle();
    expect(f.dispatch).not.toHaveBeenCalled();
  });

  it("is kept when a room send started in it before the person left", async () => {
    const f = fixture({ selectedId: "room", groups: [room("old", history, said), { ...room("other", []), id: "other" }] });
    noteNewThread({ type: "newGroupTask", groupId: "room" }, "draft");
    f.show({ selectedId: "room", groups: [room("draft", withDraft()), { ...room("other", []), id: "other" }] });
    f.threads.track({ type: "sendGroup", groupId: "room", text: "hi" });
    f.show({ selectedId: "other", groups: [room("draft", withDraft()), { ...room("other", []), id: "other" }] });
    await f.settle();
    expect(f.dispatch).not.toHaveBeenCalled();
  });
});

describe("the thread a person came from", () => {
  it("is remembered for the thread they opened from it, within one bot", () => {
    const f = fixture({ selectedId: "ada", bots: [bot("from-a", history, said)] });
    f.show({ selectedId: "ada", bots: [bot("to-b", [task("to-b"), ...history])] });
    expect(threadCameFrom("to-b")).toBe("from-a");
  });

  it("is not remembered across bots", () => {
    const f = fixture({ selectedId: "ada", bots: [bot("x1", history, said), { id: "bo", threadId: "y1", tasks: [], messages: [] }] });
    f.show({ selectedId: "bo", bots: [bot("x1", history, said), { id: "bo", threadId: "y1", tasks: [], messages: [] }] });
    expect(threadCameFrom("y1")).toBeUndefined();
  });
});

describe("withDraftThreads", () => {
  it("passes every action on and marks a New thread click", () => {
    const dispatch = vi.fn();
    const store = { getState: () => ({ selectedId: "", activeView: "chat", bots: [], groups: [] }) as unknown as AppState, subscribe: () => () => {} };
    const wrapped = withDraftThreads(dispatch, store);
    wrapped({ type: "newTask", botId: "ada" });
    expect(dispatch).toHaveBeenCalledWith({ type: "newTask", botId: "ada" });
  });
});
