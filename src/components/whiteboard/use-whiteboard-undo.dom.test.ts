// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { WhiteboardEditor } from "./use-whiteboard-undo";

const board = vi.hoisted(() => ({ elements: new Map<string, Record<string, unknown>>(), writes: [] as unknown[][], fail: null as null | { ok: false; refused?: boolean } }));
vi.mock("@/state/whiteboards", () => ({
  whiteboardView: () => ({ elements: board.elements, page: "p1" }),
  noteWhiteboardTyping: () => {},
  writeWhiteboard: async (_boardId: string, ops: Array<Record<string, unknown> & { op: string; id?: string; element?: { id: string }; set?: Record<string, unknown> }>) => {
    board.writes.push(ops);
    if (board.fail) return board.fail;
    const revs: Record<string, number> = {};
    for (const op of ops) {
      const id = op.op === "add" ? op.element!.id : op.id!;
      const known = board.elements.get(id);
      if (op.op === "delete") board.elements.delete(id);
      else if (op.op === "add") board.elements.set(id, { ...op.element, rev: 1, by: { kind: "person", id: "ana" } });
      else if (known) board.elements.set(id, { ...known, ...op.set, rev: (known.rev as number) + 1, by: { kind: "person", id: "ana" } });
      revs[id] = (board.elements.get(id)?.rev as number | undefined) ?? 0;
    }
    return { ok: true, result: { revs } };
  },
}));

const { useWhiteboardEditor } = await import("./use-whiteboard-undo");
const { WHITEBOARD_LIMITS } = await import("../../../shared/whiteboard");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let editor: WhiteboardEditor;
let host: HTMLDivElement;
let root: Root;
function Probe() { editor = useWhiteboardEditor("wb1"); return null; }
const settle = () => act(async () => { for (let i = 0; i < 12; i += 1) await Promise.resolve(); });
const put = (id: string, x = 0, by: "person" | "bot" = "person") => { board.elements.set(id, { id, type: "sticky", x, y: 0, z: "V", rev: 1, by: { kind: by, id: by === "bot" ? "rai" : "ana" } }); };
const move = async (id: string, x: number) => { await act(async () => { editor.patch([{ id, set: { x } }]); }); await settle(); };
const undo = async () => { await act(async () => { editor.undo(); }); await settle(); };
const redo = async () => { await act(async () => { editor.redo(); }); await settle(); };
const xs = (...ids: string[]) => ids.map((id) => board.elements.get(id)?.x);

beforeEach(() => {
  board.elements = new Map();
  board.writes = [];
  board.fail = null;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root.render(createElement(Probe)));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("Undo steps of the person (AC-33)", () => {
  it("keeps the last 100 steps and drops the oldest when a 101st change comes", async () => {
    expect(WHITEBOARD_LIMITS.undoSteps).toBe(100);
    for (let i = 0; i < 101; i += 1) put(`e${i}`);
    for (let i = 0; i < 101; i += 1) await move(`e${i}`, 50);
    board.writes = [];
    for (let i = 0; i < 105; i += 1) await undo();
    expect(board.writes).toHaveLength(100);
    expect(board.elements.get("e0")!.x).toBe(50);
    expect(board.elements.get("e1")!.x).toBe(0);
    expect(board.elements.get("e100")!.x).toBe(0);
  });

  it("undoes the last own change first and goes back one change at a time", async () => {
    put("a");
    await move("a", 10);
    await move("a", 20);
    await undo();
    expect(xs("a")).toEqual([10]);
    await undo();
    expect(xs("a")).toEqual([0]);
  });

  it("leaves a bot's change alone and does not count it as a step", async () => {
    put("a");
    put("b");
    put("c");
    await move("a", 10);
    board.elements.set("b", { ...board.elements.get("b")!, x: 99, rev: 2, by: { kind: "bot", id: "rai" } });
    await move("c", 30);
    await undo();
    await undo();
    expect(xs("a", "b", "c")).toEqual([0, 99, 0]);
    board.writes = [];
    await undo();
    expect(board.writes).toEqual([]);
    expect(xs("b")).toEqual([99]);
  });

  it("skips the own change of an element that a bot changed after it", async () => {
    put("a");
    await move("a", 10);
    board.elements.set("a", { ...board.elements.get("a")!, x: 77, rev: 5, by: { kind: "bot", id: "rai" } });
    board.writes = [];
    await undo();
    expect(board.writes).toEqual([]);
    expect(xs("a")).toEqual([77]);
  });

  it("puts an undone change back with Redo, one change at a time, and forgets it after a new change", async () => {
    put("a");
    await move("a", 10);
    await move("a", 20);
    expect([editor.canUndo, editor.canRedo]).toEqual([true, false]);
    await undo();
    await undo();
    expect([xs("a")[0], editor.canUndo, editor.canRedo]).toEqual([0, false, true]);
    await redo();
    await redo();
    expect([xs("a")[0], editor.canUndo, editor.canRedo]).toEqual([20, true, false]);
    await undo();
    expect(xs("a")).toEqual([10]);
    await move("a", 30);
    expect(editor.canRedo).toBe(false);
    await redo();
    expect(xs("a")).toEqual([30]);
  });

  it("takes back every change when Undo is pressed faster than the server answers", async () => {
    put("a");
    await act(async () => { for (const x of [10, 20, 30]) editor.patch([{ id: "a", set: { x } }]); editor.undo(); editor.undo(); });
    await settle();
    expect(xs("a")).toEqual([10]);
    await undo();
    expect(xs("a")).toEqual([0]);
  });

  it("goes on undoing older changes of an item that Undo brought back", async () => {
    put("a");
    await move("a", 10);
    await move("a", 20);
    await act(async () => editor.remove(["a"]));
    await settle();
    expect(board.elements.has("a")).toBe(false);
    await undo();
    expect(xs("a")).toEqual([20]);
    await undo();
    expect(xs("a")).toEqual([10]);
    await undo();
    expect(xs("a")).toEqual([0]);
    await redo();
    await redo();
    await redo();
    expect(board.elements.has("a")).toBe(false);
  });

  it("goes past a change that a bot replaced to the one before it", async () => {
    put("a");
    put("b");
    await move("a", 10);
    await move("b", 10);
    board.elements.set("b", { ...board.elements.get("b")!, x: 77, rev: 5, by: { kind: "bot", id: "rai" } });
    await undo();
    expect(xs("a", "b")).toEqual([0, 77]);
  });

  it("copies items next to themselves with the arrow between them, as one step", async () => {
    put("a");
    put("b", 300);
    put("c", 600);
    const arrow = (id: string, from: string, to: string) => board.elements.set(id, { id, type: "arrow", from: { id: from }, to: { id: to }, rev: 1, z: "V", by: { kind: "person", id: "ana" } });
    arrow("ab", "a", "b");
    arrow("bc", "b", "c");
    let copies: string[] = [];
    await act(async () => { copies = editor.duplicate(["a", "b"]); });
    await settle();
    expect(copies).toHaveLength(2);
    expect(xs(...copies)).toEqual([20, 320]);
    expect(board.elements.size).toBe(8);
    const copied = [...board.elements.values()].filter((el) => el.type === "arrow" && el.id !== "ab" && el.id !== "bc");
    expect(copied.map((el) => [el.from, el.to])).toEqual([[{ id: copies[0] }, { id: copies[1] }]]);
    await undo();
    expect(board.elements.size).toBe(5);
  });

  it("splits a copy or a delete of more items than one write holds, arrows never without their items", async () => {
    const count = WHITEBOARD_LIMITS.opsPerWrite + 10;
    for (let i = 0; i < count; i += 1) put(`n${i}`, i);
    board.elements.set("line", { id: "line", type: "arrow", from: { id: "n0" }, to: { id: `n${count - 1}` }, rev: 1, z: "V", by: { kind: "person", id: "ana" } });
    let copies: string[] = [];
    await act(async () => { copies = editor.duplicate([...board.elements.keys()]); });
    await settle();
    expect(board.writes.map((ops) => ops.length)).toEqual([200, 11]);
    expect(copies.every((id) => board.elements.has(id))).toBe(true);
    board.writes = [];
    await act(async () => { editor.remove([...board.elements.keys()]); });
    await settle();
    expect(board.elements.size).toBe(0);
    expect(board.writes.flat().slice(0, 2).map((op) => (op as { id: string }).id)).toContain("line");
  });

  it("lets a change made right after Undo stand", async () => {
    put("a");
    put("b");
    await move("b", 5);
    await act(async () => { editor.patch([{ id: "a", set: { x: 20 } }]); editor.undo(); editor.patch([{ id: "a", set: { x: 99 } }]); });
    await settle();
    expect(xs("a", "b")).toEqual([99, 5]);
    await undo();
    expect(xs("a", "b")).toEqual([20, 5]);
    await undo();
    expect(xs("a", "b")).toEqual([0, 5]);
  });

  it("keeps the step when the connection drops, and lets it go when the server refuses it", async () => {
    put("a");
    await move("a", 10);
    board.fail = { ok: false };
    await undo();
    expect([editor.canUndo, editor.canRedo]).toEqual([true, false]);
    board.fail = null;
    await undo();
    expect([xs("a")[0], editor.canRedo]).toEqual([0, true]);
    board.fail = { ok: false, refused: true };
    await redo();
    expect([editor.canUndo, editor.canRedo]).toEqual([false, false]);
  });
});
