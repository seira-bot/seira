// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Whiteboard, WhiteboardElement, WhiteboardFrame, WhiteboardOp, WhiteboardWriteResult } from "../../shared/whiteboard";
import type { WhiteboardEditor } from "@/components/whiteboard/use-whiteboard-undo";

const fixture = vi.hoisted(() => ({ api: vi.fn(async (..._args: unknown[]) => ({}) as unknown) }));
vi.mock("@/state/api", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/api")>(),
  api: (...args: unknown[]) => fixture.api(...args),
}));
vi.mock("@/lib/live-events", () => ({ listenLiveFrames: () => () => undefined }));

const { ApiError } = await import("@/state/api");
const { acquireWhiteboard, applyWhiteboardFrame, resetWhiteboardsForTest, whiteboardView, writeWhiteboard } = await import("./whiteboards");
const { useWhiteboardEditor } = await import("@/components/whiteboard/use-whiteboard-undo");

const person = { kind: "person", id: "ana" } as const;
const bot = { kind: "bot", id: "rai" } as const;
const sticky = (id: string, extra: Partial<WhiteboardElement> = {}, rev = 1): WhiteboardElement => ({
  id, page: "p1", z: "V", rev, by: person, updatedAt: 1, type: "sticky", x: 0, y: 0, w: 200, h: 160, text: id, color: "yellow", ...extra,
} as WhiteboardElement);
const board = (elements: WhiteboardElement[]): Whiteboard & { claims: [] } => ({
  id: "wb1", threadId: "t1", title: "Plan", pages: [{ id: "p1", name: "Page 1", at: 0 }], seq: 1, elementCount: elements.length,
  createdBy: person, createdAt: 1, updatedAt: 1, page: "p1", elements, claims: [],
});
const changed = (seq: number, elements: WhiteboardElement[], removed: string[] = []): WhiteboardFrame =>
  ({ kind: "whiteboard.changed", boardId: "wb1", threadId: "t1", boardSeq: seq, elements, removed });
const result = (revs: Record<string, number>, removed: string[] = []): WhiteboardWriteResult =>
  ({ writeId: "w", seq: 2, revs, added: [], changed: Object.keys(revs), removed, issues: [], moreIssues: 0 });
const refusal = (stored: WhiteboardElement) =>
  new ApiError("changed", 409, { refused: [{ index: 0, id: stored.id, code: "whiteboard_changed", message: "changed", stored }] });

interface Held { ops: Array<WhiteboardOp & { ifRev?: number }>; resolve: (value: unknown) => void; reject: (error: unknown) => void }
let held: Held[] = [];

function serve(elements: WhiteboardElement[]) {
  held = [];
  fixture.api.mockImplementation(async (path: unknown, init?: unknown) => {
    if (String(path).endsWith("/write")) {
      return new Promise((resolve, reject) => {
        held.push({ ops: JSON.parse((init as RequestInit).body as string).ops, resolve, reject });
      });
    }
    return board(elements);
  });
}
const open = async (elements: WhiteboardElement[]) => {
  serve(elements);
  acquireWhiteboard("wb1");
  await vi.waitFor(() => expect(whiteboardView("wb1").status).toBe("ready"));
};
const el = (id: string) => whiteboardView("wb1").elements.get(id) as (WhiteboardElement & { x: number; y: number; text: string }) | undefined;
const sent = async (count: number) => { await vi.waitFor(() => expect(held).toHaveLength(count)); return held[count - 1]!; };
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const update = (id: string, set: Record<string, unknown>): WhiteboardOp => ({ op: "update", id, set });

beforeEach(() => {
  fixture.api.mockReset();
  resetWhiteboardsForTest();
});
afterEach(() => resetWhiteboardsForTest());

describe("whiteboard write guards", () => {
  it("sends the revision of the element at the time of the change, also when a frame changes it before the request", async () => {
    await open([sticky("a"), sticky("b")]);
    const first = writeWhiteboard("wb1", [update("b", { x: 1 })]);
    const second = writeWhiteboard("wb1", [update("a", { x: 40 })]);
    const botEdit = sticky("a", { text: "bot", by: bot }, 2);
    applyWhiteboardFrame(changed(2, [botEdit]));
    (await sent(1)).resolve(result({ b: 2 }));
    await first;
    const request = await sent(2);
    expect(request.ops).toEqual([{ op: "update", id: "a", set: { x: 40 }, ifRev: 1 }]);
    request.reject(refusal(botEdit));
    expect((await second).ok).toBe(false);
    expect(el("a")).toEqual(botEdit);
    expect(whiteboardView("wb1").note).toBe("refused");
  });

  it("keeps a local change on top of a change from another writer until the server answers", async () => {
    await open([sticky("a")]);
    const write = writeWhiteboard("wb1", [update("a", { x: 40 })]);
    await sent(1);
    applyWhiteboardFrame(changed(2, [sticky("a", { text: "bot", by: bot }, 2)]));
    expect(el("a")).toMatchObject({ x: 40, text: "bot", rev: 2 });
    (await sent(1)).resolve(result({ a: 3 }));
    await write;
    expect(el("a")).toMatchObject({ x: 40, text: "bot", rev: 3 });
  });

  it("sends the revision of a deleted element, also when a frame changes it before the request", async () => {
    await open([sticky("a"), sticky("b")]);
    const first = writeWhiteboard("wb1", [update("b", { x: 1 })]);
    const second = writeWhiteboard("wb1", [{ op: "delete", id: "a" }]);
    expect(el("a")).toBeUndefined();
    applyWhiteboardFrame(changed(2, [sticky("a", { text: "bot", by: bot }, 2)]));
    (await sent(1)).resolve(result({ b: 2 }));
    await first;
    const request = await sent(2);
    expect(request.ops).toEqual([{ op: "delete", id: "a", ifRev: 1 }]);
    request.resolve(result({}, ["a"]));
    expect((await second).ok).toBe(true);
    expect(el("a")).toBeUndefined();
  });

  it("sends the revision of a deleted element when nothing else happened", async () => {
    await open([sticky("a")]);
    const write = writeWhiteboard("wb1", [{ op: "delete", id: "a" }]);
    const request = await sent(1);
    expect(request.ops).toEqual([{ op: "delete", id: "a", ifRev: 1 }]);
    request.resolve(result({}, ["a"]));
    await write;
  });

  it("lets a second write on one element carry the revision that the first one returned", async () => {
    await open([sticky("a")]);
    const first = writeWhiteboard("wb1", [update("a", { x: 40 })]);
    const second = writeWhiteboard("wb1", [update("a", { y: 50 })]);
    (await sent(1)).resolve(result({ a: 2 }));
    await first;
    const request = await sent(2);
    expect(request.ops).toEqual([{ op: "update", id: "a", set: { y: 50 }, ifRev: 2 }]);
    request.resolve(result({ a: 3 }));
    expect((await second).ok).toBe(true);
    expect(el("a")).toMatchObject({ x: 40, y: 50, rev: 3 });
  });

  it("lets an update of an element that was just added carry the revision that the add returned", async () => {
    await open([]);
    const add = writeWhiteboard("wb1", [{ op: "add", element: { id: "n", type: "sticky", x: 0, y: 0, w: 200, h: 160, text: "n", color: "yellow", z: "V", page: "p1" } }]);
    const edit = writeWhiteboard("wb1", [update("n", { text: "edited" })]);
    expect(el("n")).toMatchObject({ text: "edited" });
    (await sent(1)).resolve(result({ n: 1 }));
    await add;
    const request = await sent(2);
    expect(request.ops).toEqual([{ op: "update", id: "n", set: { text: "edited" }, ifRev: 1 }]);
    request.resolve(result({ n: 2 }));
    await edit;
    expect(el("n")).toMatchObject({ text: "edited", rev: 2 });
  });

  it("guards an update of an element that was just added when a bot changes it before the request", async () => {
    await open([sticky("a")]);
    const add = writeWhiteboard("wb1", [{ op: "add", element: { id: "n", type: "sticky", x: 0, y: 0, w: 200, h: 160, text: "n", color: "yellow", z: "V", page: "p1" } }]);
    const other = writeWhiteboard("wb1", [update("a", { x: 10 })]);
    const edit = writeWhiteboard("wb1", [update("n", { text: "edited" })]);
    (await sent(1)).resolve(result({ n: 1 }));
    await add;
    const hold = await sent(2);
    applyWhiteboardFrame(changed(2, [sticky("n", { by: bot, text: "bot" }, 2)]));
    hold.resolve(result({ a: 2 }));
    await other;
    const request = await sent(3);
    expect(request.ops).toEqual([{ op: "update", id: "n", set: { text: "edited" }, ifRev: 1 }]);
    request.reject(refusal(sticky("n", { by: bot, text: "bot" }, 2)));
    expect((await edit).ok).toBe(false);
    expect(el("n")).toMatchObject({ text: "bot", rev: 2 });
  });

  it("shows the first write at its returned revision when the second write fails", async () => {
    await open([sticky("a")]);
    const first = writeWhiteboard("wb1", [update("a", { x: 40 })]);
    const second = writeWhiteboard("wb1", [update("a", { y: 50 })]);
    (await sent(1)).resolve(result({ a: 2 }));
    await first;
    (await sent(2)).reject(new ApiError("down", 500, {}));
    expect((await second).ok).toBe(false);
    expect(el("a")).toMatchObject({ x: 40, y: 0, rev: 2 });
    expect(whiteboardView("wb1").note).toBe("failed");
  });

  it("shows no duplicate and keeps the returned revision when the frame of an own write comes before the answer", async () => {
    await open([sticky("a")]);
    const edit = writeWhiteboard("wb1", [update("a", { x: 40 })]);
    const add = writeWhiteboard("wb1", [{ op: "add", element: { id: "n", type: "sticky", x: 0, y: 0, w: 200, h: 160, text: "n", color: "yellow", z: "W", page: "p1" } }]);
    applyWhiteboardFrame(changed(2, [sticky("a", { x: 40, by: { kind: "person", id: "you" } }, 2)]));
    (await sent(1)).resolve(result({ a: 2 }));
    await edit;
    applyWhiteboardFrame(changed(3, [sticky("n", { by: { kind: "person", id: "you" } }, 1)]));
    expect(el("n")?.rev).toBe(1);
    (await sent(2)).resolve(result({ n: 1 }));
    await add;
    expect([...whiteboardView("wb1").elements.keys()].sort()).toEqual(["a", "n"]);
    expect(el("a")).toMatchObject({ x: 40, rev: 2 });
    expect(el("n")?.rev).toBe(1);
  });

  describe("Undo", () => {
    let root: Root;
    let editor: WhiteboardEditor;
    function Probe() {
      editor = useWhiteboardEditor("wb1");
      return null;
    }
    beforeEach(() => { root = createRoot(document.createElement("div")); });
    afterEach(async () => { await act(async () => root.unmount()); });

    async function openWithStep(): Promise<void> {
      await open([sticky("a")]);
      await act(async () => { root.render(createElement(Probe)); });
      editor.patch([{ id: "a", set: { x: 40 } }]);
      (await sent(1)).resolve(result({ a: 2 }));
      await flush();
      expect(el("a")).toMatchObject({ x: 40, rev: 2 });
    }

    it("sends the revision of its step and leaves a bot change in place when the bot edits before the request", async () => {
      await openWithStep();
      const botEdit = sticky("a", { x: 40, text: "bot", by: bot }, 3);
      editor.undo();
      applyWhiteboardFrame(changed(2, [botEdit]));
      const request = await sent(2);
      expect(request.ops).toEqual([{ op: "update", id: "a", set: { x: 0 }, ifRev: 2 }]);
      request.reject(refusal(botEdit));
      await flush();
      expect(el("a")).toEqual(botEdit);
      expect(whiteboardView("wb1").note).toBe("refused");
    });

    it("sends the revision of its step and succeeds when nothing else changed", async () => {
      await openWithStep();
      editor.undo();
      expect(el("a")?.x).toBe(0);
      const request = await sent(2);
      expect(request.ops).toEqual([{ op: "update", id: "a", set: { x: 0 }, ifRev: 2 }]);
      request.resolve(result({ a: 3 }));
      await flush();
      expect(el("a")).toMatchObject({ x: 0, rev: 3 });
      expect(whiteboardView("wb1").note).toBeNull();
    });
  });
});
