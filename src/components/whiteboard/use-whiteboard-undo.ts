import { useMemo, useReducer, useRef } from "react";

import type { WhiteboardElement, WhiteboardElementInput, WhiteboardEnd, WhiteboardOp } from "../../../shared/whiteboard";
import { WHITEBOARD_LIMITS } from "../../../shared/whiteboard";
import { noteWhiteboardTyping, renameWhiteboard, whiteboardView, writeWhiteboard, type WriteOutcome } from "@/state/whiteboards";
import { arrowsOn, byZ, newElementId, topKeys } from "./whiteboard-model";

type Patch = Record<string, unknown>;

/** What a person does to the whiteboard. Each call is one write and one step for Undo, or more when it has more ops than
 * one write can hold. */
export interface WhiteboardEditor {
  add(inputs: readonly WhiteboardElementInput[]): string[];
  patch(items: ReadonlyArray<{ id: string; set: Patch }>): void;
  remove(ids: readonly string[]): void;
  /** Copies the elements next to themselves, with the arrows between them. Gives the ids of the copies. */
  duplicate(ids: readonly string[]): string[];
  undo(): void;
  redo(): void;
  canUndo: boolean;
  canRedo: boolean;
  rename(title: string): void;
  typing(id: string): void;
}

/** One write that can be taken back. `ops` take it back, `revs` are the marks of the states the write left behind, and
 * `before` the marks of those it found. */
interface Step {
  page: string;
  ops: WhiteboardOp[];
  revs: Record<string, number>;
  before: Record<string, number>;
}

interface History {
  boardId: string;
  undo: Step[];
  redo: Step[];
  /** The rev each element has after the last own write. The shown elements can lag behind while writes are in flight. */
  own: Map<string, number>;
  /** How often each element was added. An element that comes back starts at rev 1 again, so a rev alone names no state. */
  lives: Map<string, number>;
  /** How many own changes of each element are on their way to the server. */
  sending: Map<string, number>;
  tail: Promise<void> | null;
}

const COPY_OFFSET = 20;
const REVS_PER_LIFE = 1e9;
const fresh = (boardId: string): History => ({ boardId, undo: [], redo: [], own: new Map(), lives: new Map(), sending: new Map(), tail: null });

function strip(el: WhiteboardElement): WhiteboardElementInput {
  const { rev: _rev, by: _by, updatedAt: _updatedAt, ...rest } = el;
  return rest as WhiteboardElementInput;
}

function inverseOf(ops: readonly WhiteboardOp[], elements: ReadonlyMap<string, WhiteboardElement>): WhiteboardOp[] {
  const removals: Array<{ op: WhiteboardOp; arrow: boolean }> = [];
  const updates: WhiteboardOp[] = [];
  const restores: Array<{ op: WhiteboardOp; arrow: boolean }> = [];
  for (const op of ops) {
    if (op.op === "add") {
      if (op.element.id !== undefined) removals.push({ op: { op: "delete", id: op.element.id }, arrow: op.element.type === "arrow" });
      continue;
    }
    const prior = elements.get(op.id);
    if (!prior) continue;
    if (op.op === "delete") {
      restores.push({ op: { op: "add", element: strip(prior) }, arrow: prior.type === "arrow" });
      continue;
    }
    const before: Patch = {};
    for (const key of Object.keys(op.set)) before[key] = (prior as unknown as Patch)[key] ?? null;
    updates.push({ op: "update", id: op.id, set: before });
  }
  const arrowsFirst = removals.sort((a, b) => Number(b.arrow) - Number(a.arrow));
  const arrowsLast = restores.sort((a, b) => Number(a.arrow) - Number(b.arrow));
  return [...arrowsFirst.map((r) => r.op), ...updates, ...arrowsLast.map((r) => r.op)];
}

/** The person's own changes, newest last, at most 100 steps. A step skips every element that changed after it, so
 * Undo never takes back what a bot did. Undo and Redo act on the page that is open. */
export function useWhiteboardEditor(boardId: string): WhiteboardEditor {
  const ref = useRef<History>(fresh(boardId));
  if (ref.current.boardId !== boardId) ref.current = fresh(boardId);
  const [, changed] = useReducer((n: number) => n + 1, 0);
  const history = ref.current;

  const actions = useMemo(() => {
    const mark = (id: string, rev: number) => (history.lives.get(id) ?? 0) * REVS_PER_LIFE + rev;
    const queue = (job: () => Promise<void> | void): void => {
      const next = history.tail ? history.tail.then(job) : Promise.resolve(job());
      const tail = next.catch(() => undefined).then(() => { if (history.tail === tail) history.tail = null; });
      history.tail = tail;
    };
    const send = (ops: WhiteboardOp[]) => {
      const { elements, page } = whiteboardView(boardId);
      const inverse = inverseOf(ops, elements);
      const seen = ops.flatMap((op) => (op.op === "add" ? [] : [[op.id, elements.get(op.id)?.rev ?? 0] as const]));
      const settled = (outcome: WriteOutcome): Step | null => {
        if (!outcome.ok || !outcome.result) return null;
        const before = Object.fromEntries(seen.map(([id, rev]) => [id, mark(id, Math.max(rev, history.own.get(id) ?? 0))]));
        const { revs } = outcome.result;
        for (const op of ops) {
          if (op.op === "delete") history.own.delete(op.id);
          else if (op.op === "add" && op.element.id !== undefined) history.lives.set(op.element.id, (history.lives.get(op.element.id) ?? 0) + 1);
        }
        for (const [id, rev] of Object.entries(revs)) history.own.set(id, rev);
        return { page, ops: inverse, revs: Object.fromEntries(Object.entries(revs).map(([id, rev]) => [id, mark(id, rev)])), before };
      };
      return { outcome: writeWhiteboard(boardId, ops), settled };
    };
    const run = (all: WhiteboardOp[]): void => {
      if (all.length === 0) return;
      const ops = all.slice(0, WHITEBOARD_LIMITS.opsPerWrite);
      const { outcome, settled } = send(ops);
      const ids = ops.flatMap((op) => (op.op === "add" ? op.element.id ?? [] : op.id));
      const sending = (by: number) => { for (const id of ids) history.sending.set(id, (history.sending.get(id) ?? 0) + by); };
      sending(1);
      queue(async () => {
        const step = settled(await outcome.finally(() => sending(-1)));
        if (!step || step.ops.length === 0) return;
        history.undo = [...history.undo, step].slice(-WHITEBOARD_LIMITS.undoSteps);
        history.redo = [];
        changed();
      });
      run(all.slice(ops.length));
    };
    const usable = (step: Step): WhiteboardOp[] => {
      const { elements } = whiteboardView(boardId);
      return step.ops.filter((op) => {
        if (op.op === "add") return op.element.id !== undefined && !elements.has(op.element.id);
        const el = elements.get(op.id);
        return el !== undefined && mark(op.id, el.rev) === step.revs[op.id] && el.by.kind === "person";
      });
    };
    /** An element that is back in an earlier state counts for the older steps as if it never left it. */
    const follow = (steps: Step[], done: Step, revs: Record<string, number>): Step[] => steps.map((older) => {
      const moved = { ...older.revs };
      for (const op of done.ops) {
        const id = op.op === "add" ? op.element.id! : op.id;
        if (revs[id] !== undefined && moved[id] !== undefined && moved[id] === done.before[id]) moved[id] = revs[id]!;
      }
      return { ...older, revs: moved };
    });
    const travel = (from: "undo" | "redo", to: "undo" | "redo") => queue(async () => {
      const { page } = whiteboardView(boardId);
      for (;;) {
        const at = history[from].findLastIndex((step) => step.page === page);
        if (at < 0) break;
        const step = history[from][at]!;
        // The person changed this element again after pressing Undo or Redo: the newer change stands.
        if (step.ops.some((op) => (history.sending.get(op.op === "add" ? op.element.id! : op.id) ?? 0) > 0)) break;
        history[from] = history[from].filter((_, i) => i !== at);
        const ops = usable(step);
        if (ops.length === 0) continue;
        const { outcome, settled } = send(ops);
        const answer = await outcome;
        const back = settled(answer);
        if (!answer.ok && !answer.refused) history[from] = history[from].toSpliced(at, 0, step);
        if (back) {
          for (const side of ["undo", "redo"] as const) history[side] = follow(history[side], step, back.revs);
          history[to] = [...history[to], back];
        }
        break;
      }
      changed();
    });
    const add = (inputs: readonly WhiteboardElementInput[]): string[] => {
      const { elements, page } = whiteboardView(boardId);
      const keys = topKeys(elements, inputs.length);
      const ids: string[] = [];
      run(inputs.map((input, i): WhiteboardOp => {
        const id = input.id ?? newElementId();
        ids.push(id);
        return { op: "add", element: { ...input, id, page: input.page ?? page, z: input.z ?? keys[i]! } };
      }));
      return ids;
    };
    return {
      add,
      patch(items) {
        run(items.filter((item) => Object.keys(item.set).length > 0).map((item): WhiteboardOp => ({ op: "update", id: item.id, set: item.set })));
      },
      remove(ids) {
        const elements = whiteboardView(boardId).elements;
        const wanted = new Set(ids.filter((id) => elements.has(id)));
        const attached = arrowsOn(elements, wanted).filter((id) => !wanted.has(id));
        const isArrow = (id: string) => elements.get(id)?.type === "arrow";
        run([...wanted, ...attached].sort((a, b) => Number(isArrow(b)) - Number(isArrow(a))).map((id): WhiteboardOp => ({ op: "delete", id })));
      },
      duplicate(ids) {
        const { elements } = whiteboardView(boardId);
        const wanted = new Set(ids);
        const between = arrowsOn(elements, wanted).filter((id) => {
          const el = elements.get(id);
          return el?.type === "arrow" && "id" in el.from && "id" in el.to && wanted.has(el.from.id) && wanted.has(el.to.id);
        });
        const originals = [...new Set([...ids, ...between])].flatMap((id) => elements.get(id) ?? []).sort(byZ);
        const copies = new Map(originals.map((el) => [el.id, newElementId()] as const));
        const end = (one: WhiteboardEnd): WhiteboardEnd => ("id" in one
          ? { ...one, id: copies.get(one.id) ?? one.id }
          : { ...one, x: one.x + COPY_OFFSET, y: one.y + COPY_OFFSET });
        const inputs = originals.map((el) => {
          const { z: _z, locked: _locked, group: _group, ...rest } = strip(el);
          const moved = el.type === "arrow" ? { from: end(el.from), to: end(el.to) } : { x: el.x + COPY_OFFSET, y: el.y + COPY_OFFSET };
          return { ...rest, ...moved, id: copies.get(el.id)! } as WhiteboardElementInput;
        });
        add([...inputs.filter((el) => el.type !== "arrow"), ...inputs.filter((el) => el.type === "arrow")]);
        return ids.flatMap((id) => copies.get(id) ?? []);
      },
      undo: () => travel("undo", "redo"),
      redo: () => travel("redo", "undo"),
      rename(title) {
        void renameWhiteboard(boardId, title);
      },
      typing(id) {
        noteWhiteboardTyping(boardId, id);
      },
    } satisfies Omit<WhiteboardEditor, "canUndo" | "canRedo">;
  }, [boardId, history]);

  const { page } = whiteboardView(boardId);
  const canUndo = history.undo.some((step) => step.page === page);
  const canRedo = history.redo.some((step) => step.page === page);
  return useMemo(() => ({ ...actions, canUndo, canRedo }), [actions, canUndo, canRedo]);
}
