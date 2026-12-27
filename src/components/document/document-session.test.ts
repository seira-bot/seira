// @vitest-environment happy-dom
import { deleteSelection } from "prosemirror-commands";
import { NodeSelection, TextSelection, type Command } from "prosemirror-state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DOCUMENT_LIMITS, documentMarkdown, type DocumentBlock, type DocumentOp, type DocumentSave, type DocumentState } from "../../../shared/document";
import { applyDocumentOps } from "../../../server/documents/ops";
import { openDocumentStore } from "../../../server/documents/store";
import { pastedBlocks, pastedText } from "./document-clipboard";
import { blockCommands, deleteBlock, dropBlock, indent, insertBlock, instead, linkAt, moveBlock, setLink, setPictureWidth, slashKey, turnInto } from "./document-commands";
import { KeptShelf, underBlock } from "./document-kept";
import { DocumentSession } from "./document-session";
import { addColumn, addRow, cellAt, deleteColumn, deleteRow } from "./document-tables";

const by = { kind: "person", id: "p" } as const, bot = { kind: "bot", id: "mira" } as const;
const block = (id: string, seq: number, rest: Partial<DocumentBlock>): DocumentBlock => ({ id, seq, by, type: "paragraph", ...rest });
const text = (...lines: string[]) => lines.map((line, index) => block(`b${index + 1}`, 1, { text: line }));

let doc: DocumentState;
let made: number;
let writes: { seq: number; ops: readonly DocumentOp[]; title?: string }[];
/** What happens to the next writes in place of the server just taking them. */
let mishaps: ("offline" | "lost" | "too big")[];
/** How many of the next reads fail. */
let deafness: number;
let slow: boolean;
let held: (() => void)[];
/** The pictures the server keeps for the document. */
let stored: Set<string>;
/** The person's saves that the server names in a read. Null: a server from before saves had a key. */
let saves: DocumentSave[] | null;
/** Whether the server refuses a save over a change of the person's other window. One from before that rule does not. */
let checksOwn: boolean;
const PICTURE = "0f8fad5b-d9cb-469f-a165-70867728950e.png";
let session: DocumentSession;

/** The server: its own code for the ops, and the same answers. */
function serverTakes(seq: number, ops: readonly DocumentOp[], author: DocumentBlock["by"] = by) {
  const result = applyDocumentOps(doc.blocks, ops, { author, base: seq, seq: doc.seq + 1, newId: () => `b${++made}`, pictureOk: (name) => stored.has(name), checksOwn: checksOwn && author === by && saves !== null });
  if (!result.ok) return { doc, added: [], refused: result.refused.map(({ id, code }) => ({ ...(id ? { id } : {}), code })) };
  doc = { ...doc, seq: doc.seq + 1, blocks: result.blocks };
  return { doc, added: result.added, refused: null };
}
/** The document as the person's page reads it. */
const news = (): DocumentState => ({ ...doc, ...(saves ? { saves: [...saves] } : {}) });
const botWrites = (...ops: DocumentOp[]) => { expect(serverTakes(doc.seq, ops, bot).refused).toBeNull(); };

function open(blocks: DocumentBlock[] = [], kept?: KeptShelf) {
  doc = { id: "doc_0000000000000001", threadId: "t", title: "Brief", seq: 3, blockCount: blocks.length, createdBy: by, createdAt: 0, updatedAt: 0, blocks };
  session = new DocumentSession(doc, {
    write: async (seq, ops, title, key) => {
      writes.push({ seq, ops, ...(title === undefined ? {} : { title }) });
      const mishap = mishaps.shift();
      if (slow) await new Promise<void>((resolve) => held.push(resolve));
      if (mishap === "offline") throw new Error("offline");
      if (mishap === "too big") return { doc, added: [], refused: [{ code: "too_big" }] };
      const answer = serverTakes(seq, ops);
      if (key && answer.refused === null) saves?.push({ key, added: answer.added });
      if (title !== undefined) doc = { ...doc, title, seq: doc.seq + 1 };
      if (mishap === "lost") throw new Error("lost");
      return title === undefined ? answer : { ...answer, doc };
    },
    read: async () => { if (deafness) { deafness -= 1; throw new Error("offline"); } return news(); },
    saved: () => {},
    upload: async (file) => {
      if (slow) await new Promise<void>((resolve) => held.push(resolve));
      if (file.size > 5) throw Object.assign(new Error("too big"), { status: 413 });
      stored.add(PICTURE);
      return { type: "image", attachment: PICTURE };
    },
  }, kept ? { kept } : {});
}
const settle = async (ms = 0) => { await vi.advanceTimersByTimeAsync(ms); while (held.length) { held.shift()!(); await vi.advanceTimersByTimeAsync(0); } };
const lines = () => doc.blocks.map((one) => [one.type, one.text ?? ""]);
const shown = () => { const list: string[] = []; session.state.doc.forEach((node) => list.push(node.textContent)); return list; };
const ids = () => { const list: string[] = []; session.state.doc.forEach((node) => list.push(node.attrs.id as string)); return list; };

/** Puts the caret in a block, or selects from it to another place. */
function at(index: number, offset: number, toIndex = index, toOffset = offset) {
  const place = (i: number, o: number) => { let pos = 0; for (let n = 0; n < i; n += 1) pos += session.state.doc.child(n).nodeSize; return pos + 1 + o; };
  session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, place(index, offset), place(toIndex, toOffset))));
}
/** Types as the browser does: each letter passes the plugins first. */
function type(letters: string) {
  for (const letter of letters) {
    if (letter === "\n") { press("Enter"); continue; }
    const view = { state: session.state, dispatch: (tr: never) => { session.dispatch(tr); view.state = session.state; }, composing: false };
    const { from, to } = session.state.selection;
    const taken = session.state.plugins.some((plugin) => (plugin.props.handleTextInput as ((...args: unknown[]) => boolean) | undefined)?.call(plugin, view, from, to, letter));
    if (!taken) session.dispatch(session.state.tr.insertText(letter));
  }
}
const run = (command: Command) => session.run(command);
const press = (key: string) => run(blockCommands[key]!);

beforeEach(() => { vi.useFakeTimers(); writes = []; mishaps = []; deafness = 0; slow = false; held = []; stored = new Set(); saves = []; checksOwn = true; made = 100; });
afterEach(() => { session.close(); vi.useRealTimers(); });

describe("typing", () => {
  it("shows headings, lists and marks as they are typed, and saves them as Markdown", async () => {
    open();
    type("# Launch plan\n**Who** does ~~what~~ `when`\n- one\ntwo\n\nend");
    await settle(700);
    expect(lines()).toEqual([["heading", "Launch plan"], ["paragraph", "**Who** does ~~what~~ `when`"], ["bullet", "one"], ["bullet", "two"], ["paragraph", "end"]]);
    expect(shown()[1]).toBe("Who does what when");
  });

  it("puts letters typed after Enter in the new block while the server has not answered", async () => {
    slow = true;
    open();
    type("# Launch");
    await vi.advanceTimersByTimeAsync(700);
    type(" plan\nSecond line\nThird");
    await settle(700);
    await settle(700);
    expect(lines()).toEqual([["heading", "Launch plan"], ["paragraph", "Second line"], ["paragraph", "Third"]]);
    expect(writes).toHaveLength(2);
    expect(session.saving).toBe(false);
  });

  it("makes a link of a typed address, and only of a web or mail address", async () => {
    open();
    type("see https://seira.bot/docs. ok");
    expect(linkAt((at(0, 6), session.state))?.href).toBe("https://seira.bot/docs");
    expect(run(setLink({ from: 1, to: 4 }, "javascript:alert(1)"))).toBe(false);
    await settle(700);
    expect(lines()).toEqual([["paragraph", "see https://seira.bot/docs. ok"]]);
  });

  it("leaves an empty list item, and turns a heading back into text, with the keys people expect", () => {
    open([block("b1", 1, { type: "bullet", text: "one", indent: 1 }), block("b2", 1, { type: "heading", level: 1, text: "Two" })]);
    at(0, 3); press("Enter");
    press("Enter");
    expect(session.state.doc.child(1).attrs.indent).toBe(0);
    press("Enter");
    expect(session.state.doc.child(1).type.name).toBe("paragraph");
    at(2, 0); press("Backspace");
    expect(session.state.doc.child(2).type.name).toBe("paragraph");
    press("Backspace");
    expect(shown()).toEqual(["one", "Two"]);
  });

  it("turns several selected lines into a list at once, and deletes across blocks", async () => {
    open(text("one", "two", "three"));
    at(0, 1, 2, 2);
    run(turnInto({ type: "todo" }));
    run(indent(1));
    await settle(700);
    expect(doc.blocks.map((one) => [one.type, one.indent])).toEqual([["todo", 1], ["todo", 1], ["todo", 1]]);
    session.dispatch(session.state.tr.deleteSelection());
    await settle(700);
    expect(lines()).toEqual([["todo", "oree"]]);
  });

  it("opens the insert menu for a slash, and leaves no slash behind", async () => {
    open(text("one"));
    at(0, 3); type("\n/tab");
    const slash = slashKey.getState(session.state)!;
    expect(slash.query).toBe("tab");
    run(instead(slash.from, session.state.selection.from, insertBlock({ type: "table", rows: [["", ""], ["", ""]] })));
    type("Name");
    await settle(700);
    expect(doc.blocks.map((one) => one.type)).toEqual(["paragraph", "table", "paragraph"]);
    expect(doc.blocks[1]!.rows).toEqual([["Name", ""], ["", ""]]);
    session.undo(); session.undo();
    expect(shown()).toEqual(["one", "/tab"]);
    open(text("either"));
    at(0, 6); type("/or");
    expect(slashKey.getState(session.state)).toBeNull();
  });

  it("stops what is too long for a block and says so", async () => {
    open(text("one"));
    at(0, 3);
    session.dispatch(session.state.tr.insertText("x".repeat(20_001)));
    expect(shown()).toEqual(["one"]);
    expect(session.note).toBe("limit");
  });
});

describe("moving blocks and tables", () => {
  it("puts an uploaded picture at its line while the person types on, and saves its caption", async () => {
    open(text("one", "", "last"));
    at(1, 0);
    slow = true;
    const adding = session.addPictures([new File(["abc"], "chart.png")], "b2");
    expect(session.uploading).toBe(1);
    at(0, 3);
    type("!");
    await settle();
    await adding;
    slow = false;
    type("?");
    await settle(700);
    expect(session.uploading).toBe(0);
    expect(lines()).toEqual([["paragraph", "one!?"], ["image", ""], ["paragraph", "last"]]);
    expect(doc.blocks[1]!.attachment).toBe(PICTURE);
    at(1, 0);
    type("**Sales** # 1. ");
    press("Enter");
    type("after");
    await settle(700);
    expect(lines()).toEqual([["paragraph", "one!?"], ["image", "**Sales** # 1."], ["paragraph", "after"], ["paragraph", "last"]]);
  });

  it("has every picture on its way saved too before it says that all is saved", async () => {
    open(text("one", "", "", "last"));
    slow = true;
    void session.addPictures([new File(["abc"], "chart.png")], "b2");
    const saved = vi.fn();
    void session.flush().then(saved);
    // One more while the first is on its way, and one that is too big.
    void session.addPictures([new File(["abc"], "stall.png"), new File(["abcdef"], "big.png")], "b3");
    await vi.advanceTimersByTimeAsync(0);
    expect(saved).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
    await settle();
    expect(saved).toHaveBeenCalledExactlyOnceWith(true);
    expect(lines().map(([type]) => type)).toEqual(["paragraph", "image", "image", "paragraph"]);
    expect(session.note).toBe("pictureSize");
  });

  it("cuts a saved picture and pastes it elsewhere, also after the cut is saved", async () => {
    stored.add(PICTURE);
    open([block("b1", 1, { type: "image", attachment: PICTURE, text: "Sales" }), ...text("a", "b").map((one, index) => ({ ...one, id: `b${index + 2}` }))]);
    run((state, dispatch) => { dispatch?.(state.tr.setSelection(NodeSelection.create(state.doc, 0))); return true; });
    const cut = session.state.selection.content();
    run(deleteSelection);
    expect(await session.save()).toBe(true);
    expect(doc.blocks.map((one) => one.type)).toEqual(["paragraph", "paragraph"]);
    const slice = pastedBlocks(cut, session.hasPicture);
    run((state, dispatch) => { dispatch?.(state.tr.insert(state.doc.content.size, slice.content)); return true; });
    expect(await session.save()).toBe(true);
    expect(doc.blocks.at(-1)).toMatchObject({ type: "image", attachment: PICTURE, text: "Sales" });
  });

  it("resizes a picture and back, and deletes it only on the second Backspace", async () => {
    stored.add(PICTURE);
    open([...text("one"), block("b2", 1, { type: "image", attachment: PICTURE, text: "Sales" }), block("b3", 1, { text: "end" })]);
    const place = () => session.state.doc.firstChild!.nodeSize;
    run(setPictureWidth(place(), 33));
    await settle(700);
    expect(doc.blocks[1]).toMatchObject({ width: 33, text: "Sales" });
    run(setPictureWidth(place(), null));
    await settle(700);
    expect(doc.blocks[1]!.width).toBeUndefined();
    at(1, 0);
    run(turnInto({ type: "bullet" }));
    press("Shift-Enter");
    press("Backspace");
    expect(session.state.doc.child(1).type.name).toBe("image");
    expect(session.state.selection).toBeInstanceOf(NodeSelection);
    run(deleteSelection);
    await settle(700);
    expect(lines()).toEqual([["paragraph", "one"], ["paragraph", "end"]]);
    session.undo();
    await settle(700);
    expect(lines()[1]).toEqual(["image", "Sales"]);
  });

  it("says why a picture was not added, and keeps the page", async () => {
    open(text("one"));
    await session.addPictures([new File(["far too big"], "a.png")], "b1");
    expect(session.note).toBe("pictureSize");
    expect(shown()).toEqual(["one"]);
  });

  it("moves a block with the keys and by dropping it", async () => {
    open(text("one", "two", "three"));
    run(moveBlock(0, 1));
    await settle(700);
    expect(lines().map(([, line]) => line)).toEqual(["two", "one", "three"]);
    run(dropBlock(0, session.state.doc.content.size));
    await settle(700);
    expect(lines().map(([, line]) => line)).toEqual(["one", "three", "two"]);
    expect(writes.at(-1)!.ops).toEqual([{ op: "move", id: "b2", after: "b3" }]);
  });

  it("adds, copies and deletes rows and columns", async () => {
    open([block("b1", 1, { type: "table", rows: [["Name", "Role"], ["Ada", "**Lead**"]] }), block("b2", 1, { text: "" })]);
    session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, 3)));
    const cell = () => cellAt(session.state)!;
    session.dispatch(addColumn(session.state.tr, cell(), 2, 1));
    session.dispatch(addRow(session.state.tr, cell(), 1, 1));
    await settle(700);
    expect(doc.blocks[0]!.rows).toEqual([["Name", "Role", "Role"], ["Ada", "**Lead**", "**Lead**"], ["Ada", "**Lead**", "**Lead**"]]);
    session.dispatch(deleteRow(session.state.tr, cell()));
    session.dispatch(deleteColumn(session.state.tr, cell()));
    await settle(700);
    expect(doc.blocks[0]!.rows).toEqual([["Name", "Role"], ["Ada", "**Lead**"]]);
    for (let left = 2; left; left -= 1) session.dispatch(deleteColumn(session.state.tr, cell()));
    await settle(700);
    expect(doc.blocks.map((one) => one.type)).toEqual(["paragraph"]);
  });
});

describe("saving", () => {
  it("undoes and redoes only the person's own changes", async () => {
    open(text("one", "two"));
    at(0, 3); type("!");
    await settle(700);
    botWrites({ op: "update", id: "b2", set: { text: "two, by Mira" } });
    session.receive(news());
    session.undo();
    expect(shown()).toEqual(["one", "two, by Mira"]);
    expect([session.canUndo, session.canRedo]).toEqual([false, true]);
    session.redo();
    await settle(700);
    expect(lines().map(([, line]) => line)).toEqual(["one!", "two, by Mira"]);
  });

  it("brings a deleted block back with Undo", async () => {
    open(text("one", "two"));
    at(0, 0, 1, 3);
    session.dispatch(session.state.tr.deleteSelection());
    await settle(700);
    session.undo();
    await settle(700);
    expect(lines().map(([, line]) => line)).toEqual(["one", "two"]);
  });

  it.each([
    ["typed words", () => { at(0, 7); type("x"); }],
    ["a new block", () => { at(0, 7); type("\nnew"); }],
    ["a split block", () => { at(0, 4); type("\n"); }],
    ["a move", () => { run(moveBlock(0, 1)); }],
    ["a deleted block", () => { at(0, 0, 1, 5); session.dispatch(session.state.tr.deleteSelection()); }],
  ])("takes back %s when the answer of its save got lost", async (_name, change) => {
    for (const again of [false, true]) {
      open(text("one two", "three", "four"));
      mishaps = ["lost"];
      change();
      await settle(700);
      const changed = shown();
      while (session.canUndo) session.undo();
      if (again) while (session.canRedo) session.redo();
      const wanted = again ? changed : ["one two", "three", "four"];
      expect(shown()).toEqual(wanted);
      for (let wait = 0; wait < 3; wait += 1) await settle(31_000);
      expect(shown().filter(Boolean)).toEqual(wanted.filter(Boolean));
      expect(lines().map(([, line]) => line).filter(Boolean)).toEqual(wanted.filter(Boolean).map((line) => line.trimEnd()));
      session.close();
    }
  });

  it.each(["lost", "offline"] as const)("is done with a failed save once the server has everything (%s)", async (mishap) => {
    open(text("one", "two"));
    mishaps = [mishap];
    at(1, 3); type("!");
    await settle(700);
    expect(session.note).toBe("failed");
    session.undo();
    if (mishap === "lost") session.redo();
    await settle(3_000);
    expect([session.note, session.saving]).toEqual([null, false]);
    expect(lines().map(([, line]) => line)).toEqual(shown());
  });

  it.each(["lost", "offline"] as const)("sends a title again whose save failed, and only until it is there (%s)", async (mishap) => {
    open(text("one"));
    mishaps = [mishap];
    expect(await session.rename("New title", 3)).toBe(false);
    await settle(31_000);
    expect([doc.title, session.note]).toEqual(["New title", null]);
    expect(writes).toHaveLength(mishap === "lost" ? 1 : 2);
  });

  it.each([
    ["typed words", () => { at(0, 7); type("!"); }, () => type("?"), ["one two!?"]],
    ["a new block", () => { at(0, 7); type("\nthree"); }, () => type("!"), ["one two", "three!"]],
    ["a split block", () => { at(0, 4); type("\n"); }, () => session.undo(), ["one two"]],
  ])("keeps what the person does while the connection is gone, after a save of %s whose answer got lost", async (_name, change, next, wanted) => {
    open(text("one two"));
    mishaps = ["lost"]; deafness = 1;
    change();
    await settle(700);
    next();
    await settle(5_000);
    expect([session.note, deafness]).toEqual(["failed", 0]);
    await settle(60_000);
    expect([shown(), session.note]).toEqual([wanted, null]);
    expect(lines().map(([, line]) => line)).toEqual(wanted);
  });

  it("leaves a bot's block that looks like one the person took back before it was saved", async () => {
    open(text("one"));
    mishaps = ["offline"]; deafness = 1;
    run(insertBlock({ type: "divider" }));
    await settle(5_000);
    expect([session.note, deafness]).toEqual(["failed", 0]);
    session.undo();
    botWrites({ op: "insert", after: "b1", block: { type: "divider" } });
    await settle(60_000);
    expect(lines()).toEqual([["paragraph", "one"], ["divider", ""]]);
    expect(shown()).toEqual(["one", ""]);
  });

  const eve = { kind: "person", id: "eve" } as const;
  it.each(["the next read", "news"] as const)("leaves another person's line that is the same as one the person took back before it was saved, with %s", async (way) => {
    open(text("one"));
    mishaps = ["offline"];
    at(0, 3); type("\nsame");
    await settle(700);
    while (session.canUndo) session.undo();
    serverTakes(doc.seq, [{ op: "insert", after: "b1", block: { type: "paragraph", text: "same" } }], eve);
    if (way === "news") session.receive(news());
    await settle(60_000);
    expect(shown()).toEqual(["one", "same"]);
    expect(doc.blocks.map((one) => [one.text, one.by.id])).toEqual([["one", "p"], ["same", "eve"]]);
  });

  it.each<[string, () => void, DocumentOp, string[]]>([
    ["edit", () => { at(1, 3); type("!"); }, { op: "update", id: "b2", set: { text: "two!" } }, ["one", "two!", "three"]],
    ["deletion", () => { at(1, 0); run(deleteBlock(session.state.selection.from - 1)); }, { op: "delete", id: "b2" }, ["one", "three"]],
    ["move", () => { run(moveBlock(0, 1)); }, { op: "move", id: "b1", after: "b2" }, ["two", "one", "three"]],
  ])("leaves another person's %s that is the same as one the person took back before it was saved", async (_name, change, op, wanted) => {
    for (const way of ["the next read", "news"]) {
      open(text("one", "two", "three"));
      mishaps = ["offline"];
      change();
      await settle(700);
      expect(session.note).toBe("failed");
      while (session.canUndo) session.undo();
      expect(shown()).toEqual(["one", "two", "three"]);
      expect(serverTakes(doc.seq, [op], eve).refused).toBeNull();
      if (way === "news") session.receive(news());
      await settle(60_000);
      expect([way, shown(), lines().map(([, line]) => line)]).toEqual([way, wanted, wanted]);
      // The write that never arrived is over, so the next ones save as always.
      at(0, 0); type("so ");
      await settle(700);
      expect([session.note, lines()[0]![1]]).toEqual([null, `so ${wanted[0]}`]);
      session.close();
    }
  });

  it.each<[string, () => void, string[]]>([
    ["edit", () => { at(0, 3); type(" long text"); }, ["one long text", "two"]],
    ["deletion", () => { at(0, 0); run(deleteBlock(session.state.selection.from - 1)); }, ["two"]],
  ])("ends with its own %s whose answer got lost, when older news has the same person's other window in that block", async (_name, change, wanted) => {
    checksOwn = false;
    for (const way of ["after it", "while it runs"]) {
      slow = false;
      open(text("one", "two"));
      mishaps = ["lost"];
      change();
      serverTakes(doc.seq, [{ op: "update", id: "b1", set: { text: "foo" } }]);
      const older = news();
      slow = way === "while it runs";
      await vi.advanceTimersByTimeAsync(700);
      session.receive(older);
      await settle();
      expect([way, session.note, shown(), lines().map(([, line]) => line)]).toEqual([way, _name === "edit" ? "kept" : "conflict", ["foo", "two"], wanted]);
      await settle(60_000);
      expect([way, shown(), lines().map(([, line]) => line)]).toEqual([way, wanted, wanted]);
      expect(session.kept).toEqual([]);
      session.close();
    }
  });

  it("keeps a block whose deletion the person took back, when the deletion's answer got lost and older news changed the block", async () => {
    checksOwn = false;
    open(text("one", "two"));
    mishaps = ["lost"];
    at(0, 0);
    run(deleteBlock(session.state.selection.from - 1));
    serverTakes(doc.seq, [{ op: "update", id: "b1", set: { text: "foo" } }]);
    const older = news();
    await vi.advanceTimersByTimeAsync(700);
    session.undo();
    session.receive(older);
    await settle(60_000);
    expect([shown(), lines().map(([, line]) => line)]).toEqual([["foo", "two"], ["foo", "two"]]);
  });

  it.each([199, 200, 300])("keeps the words typed after a save whose answer got lost, %i changes of others later", async (count) => {
    open(text("one", "two"));
    mishaps = ["lost"];
    at(0, 3); type("!");
    await settle(700);
    type(" and more");
    for (let n = 0; n < count; n += 1) botWrites({ op: "update", id: "b2", set: { text: `two ${n}` } });
    saves = saves!.filter(() => count < DOCUMENT_LIMITS.keptWriters);
    await settle(60_000);
    expect(shown()).toEqual(["one! and more", `two ${count - 1}`]);
    expect(lines().map(([, line]) => line)).toEqual(shown());
  });

  it("takes back only its own line when another person adds the same one after a save whose answer got lost", async () => {
    open(text("one"));
    mishaps = ["lost"];
    at(0, 3); type("\nsame");
    await settle(700);
    while (session.canUndo) session.undo();
    serverTakes(doc.seq, [{ op: "insert", after: "b1", block: { type: "paragraph", text: "same" } }], eve);
    await settle(60_000);
    expect(shown()).toEqual(["one", "same"]);
    expect(doc.blocks.map((one) => [one.text, one.by.id])).toEqual([["one", "p"], ["same", "eve"]]);
  });

  it.each<[string, (id: string) => DocumentOp, string[]]>([
    ["moves", (id) => ({ op: "move", id, after: null }), ["new words", "one", "two"]],
    ["deletes", (id) => ({ op: "delete", id }), ["one", "two"]],
  ])("keeps one copy of a new block that a bot %s after a save whose answer got lost", async (_name, change, wanted) => {
    open(text("one", "two"));
    mishaps = ["lost"];
    at(0, 3); type("\nnew words");
    await settle(700);
    botWrites(change(doc.blocks[1]!.id));
    await settle(60_000);
    expect(shown()).toEqual(wanted);
    expect(lines().map(([, line]) => line)).toEqual(wanted);
  });

  it("makes no block twice after a lost answer of a server that does not name saves", async () => {
    saves = null;
    open(text("one"));
    mishaps = ["lost"];
    at(0, 3); type("\ntwo");
    await settle(700);
    type("!");
    await settle(60_000);
    expect(shown()).toEqual(["one", "two!"]);
    expect(lines().map(([, line]) => line)).toEqual(["one", "two!"]);
  });

  it("still knows a save whose answer got lost when news from before it comes in", async () => {
    open(text("one", "two"));
    botWrites({ op: "update", id: "b2", set: { text: "two by Mira" } });
    const older = news();
    mishaps = ["lost"];
    at(0, 3); type("!\nnew");
    await settle(700);
    type(" words");
    at(0, 4); type("?");
    session.receive(older);
    await settle(60_000);
    expect([shown(), session.note]).toEqual([["one!?", "new words", "two by Mira"], null]);
    expect(lines().map(([, line]) => line)).toEqual(shown());
  });

  it("does not write a bot's text again that was taken back after a save whose answer got lost", async () => {
    open(text("one"));
    mishaps = ["lost"];
    at(0, 3); type("!");
    await settle(700);
    for (const line of ["one by Mira", "one!"]) { botWrites({ op: "update", id: "b1", set: { text: line } }); session.receive(news()); }
    await settle(60_000);
    expect([shown(), lines()]).toEqual([["one!"], [["paragraph", "one!"]]]);
  });

  it("still saves a change that never arrived when someone else deleted the same block meanwhile", async () => {
    open(text("one", "two", "three"));
    mishaps = ["offline"];
    at(0, 3); type("!");
    let pos = 0; for (let n = 0; n < 2; n += 1) pos += session.state.doc.child(n).nodeSize;
    session.dispatch(session.state.tr.delete(pos, session.state.doc.content.size));
    await settle(700);
    expect(lines()).toHaveLength(3);
    botWrites({ op: "delete", id: "b3" });
    for (let wait = 0; wait < 3; wait += 1) await settle(31_000);
    expect(shown()).toEqual(["one!", "two"]);
    expect(lines().map(([, line]) => line)).toEqual(["one!", "two"]);
  });

  describe("undo beside others", () => {
    const key = (name: string, extra = {}) => {
      const event = new KeyboardEvent("keydown", { key: name, ctrlKey: true, ...extra });
      const view = { state: session.state, dispatch: session.dispatch };
      return session.state.plugins.some((plugin) => (plugin.props.handleKeyDown as ((...args: unknown[]) => boolean) | undefined)?.call(plugin, view, event));
    };
    /** The browser's own Undo and Redo: the app menu, the right-click menu and touch keyboards. */
    const native = (inputType: string) => {
      const event = new InputEvent("beforeinput", { inputType, cancelable: true });
      const view = { state: session.state, dispatch: session.dispatch, editable: true };
      return session.state.plugins.some((plugin) => (plugin.props.handleDOMEvents?.beforeinput as ((...args: unknown[]) => boolean) | undefined)?.call(plugin, view, event));
    };
    /** One change of the person's: four blocks after the first. */
    async function draft() {
      open(text("start"));
      const nodes = ["p1", "p2", "p3", "p4"].map((line) => session.state.schema.node("paragraph", { id: null }, session.state.schema.text(line)));
      session.dispatch(session.state.tr.insert(session.state.doc.content.size, nodes));
      await settle(700);
    }
    const idAt = (index: number) => doc.blocks[index]!.id;

    it.each([
      ["the button", () => session.undo(), () => session.redo()], ["the keys", () => key("z"), () => key("y")], ["the browser's own Undo", () => native("historyUndo"), () => native("historyRedo")],
    ])("starts fresh when a bot changes a pasted draft, with %s", async (_name, undo, redo) => {
      await draft();
      botWrites({ op: "update", id: idAt(2), set: { text: "p2 by Mira" } }, { op: "insert", after: idAt(3), block: { type: "table", rows: [["a", "b"], ["c", "d"]] } });
      session.receive(news());
      const page = ["start", "p1", "p2 by Mira", "p3", "abcd", "p4"];
      expect([shown(), session.canUndo, session.canRedo]).toEqual([page, false, false]);
      undo(); redo();
      expect(shown()).toEqual(page);
      at(2, 10); type("!?");
      undo();
      expect([shown(), session.canUndo, session.canRedo]).toEqual([page, false, true]);
      redo();
      await settle(700);
      expect(lines().map(([, line]) => line)).toEqual(["start", "p1", "p2 by Mira!?", "p3", "", "p4"]);
    });

    const line = (words: string) => ({ type: "paragraph", text: words }) as const;
    it.each<[string, DocumentBlock[], () => void, () => DocumentOp[]]>([
      ["adds a line inside new lines", text("start"), () => { at(0, 5); type("\np1\np2\np3"); }, () => [{ op: "insert", after: idAt(1), block: line("p2") }]],
      ["adds a line right above them", text("start"), () => { at(0, 5); type("\np1\np2\np3"); }, () => [{ op: "insert", after: "b1", block: line("p1") }]],
      ["adds a line right under a new divider", text("start"), () => { at(0, 5); run(insertBlock({ type: "divider" })); }, () => [{ op: "insert", after: idAt(1), block: line("p1") }]],
      ["writes in the same line", text("one"), () => { at(0, 3); type("!"); }, () => [{ op: "update", id: "b1", set: { text: "ONE" } }]],
      ["changes the first of two lines typed before a word of theirs", text("May", "end"), () => { at(0, 0); type("Launch in May\nBudget: "); }, () => [{ op: "update", id: "b1", set: { text: "Launch in May 2027" } }]],
      ["deletes the start of a word that was split", text("DELTA"), () => { at(0, 3); type("\n"); }, () => [{ op: "delete", id: "b1" }]],
      ["deletes a line that was moved", text("one", "two", "three"), () => { run(moveBlock(0, 1)); }, () => [{ op: "delete", id: "b1" }]],
      ["moves a line that was moved", text("one", "two", "three"), () => { run(moveBlock(0, 1)); }, () => [{ op: "move", id: "b1", after: "b3" }]],
      ["writes in a line with new bold words", text("one two"), () => { at(0, 0, 0, 3); press("Mod-b"); }, () => [{ op: "update", id: "b1", set: { text: "**one** two three" } }]],
      ["writes under a picture with a new width", [block("b1", 1, { type: "image", attachment: PICTURE, text: "Sales" })], () => { stored.add(PICTURE); run(setPictureWidth(0, 50)); }, () => [{ op: "update", id: "b1", set: { text: "Sales 2027" } }]],
    ])("starts fresh, and leaves the page as it is, when someone else %s", async (_name, blocks, change, ops) => {
      open(blocks);
      change();
      await settle(700);
      expect(session.canUndo).toBe(true);
      expect(serverTakes(doc.seq, ops(), { kind: "person", id: "ada" }).refused).toBeNull();
      session.receive(news());
      const page = shown(), saved = documentMarkdown(doc);
      expect([session.canUndo, session.canRedo]).toEqual([false, false]);
      session.undo(); session.redo();
      await settle(700);
      expect([shown(), documentMarkdown(doc)]).toEqual([page, saved]);
    });

    it.each<[string, DocumentOp[]]>([
      ["rewrites the lines beside it", [{ op: "update", id: "b1", set: { text: "ONE" } }, { op: "update", id: "b3", set: { text: "THREE" } }]],
      ["adds lines beside it", [{ op: "insert", after: "b1", block: line("two") }, { op: "insert", after: "b2", block: line("two") }]],
      ["moves and deletes other lines", [{ op: "move", id: "b4", after: null }, { op: "delete", id: "b3" }]],
    ])("keeps Undo and Redo of a line when someone else %s", async (_name, ops) => {
      open(text("one", "two", "three", "four"));
      at(1, 3); type("!");
      await settle(700);
      type("?");
      await settle(700);
      session.undo();
      await settle(700);
      expect(serverTakes(doc.seq, ops, { kind: "person", id: "ada" }).refused).toBeNull();
      session.receive(news());
      const page = shown(), withLine = (mine: string) => page.map((one) => (one === "two!" ? mine : one));
      session.undo();
      expect([shown(), session.canUndo]).toEqual([withLine("two"), false]);
      session.redo(); session.redo();
      expect([shown(), session.canRedo]).toEqual([withLine("two!?"), false]);
      await settle(700);
      expect(lines().map(([, one]) => one)).toEqual(shown());
    });

    it("brings back a deleted line when a bot changes an older change, or the words beside it", async () => {
      open(text("one", "two", "three"));
      at(0, 3); type("!");
      await settle(700);
      run(deleteBlock(6));
      await settle(700);
      botWrites({ op: "update", id: "b1", set: { text: "one! by Mira" } }, { op: "update", id: "b3", set: { text: "three by Mira" } });
      session.receive(news());
      session.undo();
      expect([shown(), session.canUndo]).toEqual([["one! by Mira", "two", "three by Mira"], false]);
      session.redo();
      expect([shown(), session.canRedo]).toEqual([["one! by Mira", "three by Mira"], false]);
      await settle(700);
      expect(lines().map(([, one]) => one)).toEqual(shown());
    });

    it.each([
      ["Redo", "Undo", "b1", ["by Mira", "two!"]], ["Undo", "Redo", "b2", ["one", "by Mira"]],
    ] as const)("keeps %s when a bot changes only what %s would change", async (kept, _gone, id, after) => {
      open(text("one", "two"));
      at(0, 3); type("!");
      await settle(700);
      at(1, 3); type("!");
      await settle(700);
      session.undo();
      await settle(700);
      botWrites({ op: "update", id, set: { text: "by Mira" } });
      session.receive(news());
      expect([session.canUndo, session.canRedo]).toEqual([kept === "Undo", kept === "Redo"]);
      if (kept === "Undo") session.undo(); else session.redo();
      expect(shown()).toEqual(after);
    });

    it("takes back typing in one go when a bot writes elsewhere meanwhile", () => {
      open(text("one", "two"));
      at(0, 3); type("!");
      botWrites({ op: "update", id: "b2", set: { text: "TWO" } });
      session.receive(news());
      type("?");
      session.undo();
      expect([shown(), session.canUndo]).toEqual([["one", "TWO"], false]);
    });

    it("can take back what is typed on after a bot changed the line above", () => {
      open(text("one"));
      at(0, 3); type("\na");
      botWrites({ op: "update", id: "b1", set: { text: "by Mira" } });
      session.receive(news());
      expect(session.canUndo).toBe(false);
      type("b");
      session.undo();
      expect([shown(), session.canUndo, session.canRedo]).toEqual([["by Mira", "a"], false, true]);
    });

    it("keeps the newest changes also in a long session", async () => {
      open(text("a", "b", "c", "d"));
      const pages: string[][] = [];
      for (let n = 0; n < 300; n += 1) {
        at(n === 250 ? 3 : n % 3, 1); type(String(n % 10));
        pages.push(shown().slice(0, 3));
        await settle(700);
      }
      botWrites({ op: "update", id: "b4", set: { text: "by Mira" } });
      session.receive(news());
      for (let n = 298; n >= 250; n -= 1) { session.undo(); expect(shown()).toEqual([...pages[n]!, "by Mira"]); }
      expect(session.canUndo).toBe(false);
      for (let n = 251; n < 300; n += 1) { session.redo(); expect(shown()).toEqual([...pages[n]!, "by Mira"]); }
      expect(session.canRedo).toBe(false);
    });

    it("does not delete a block again that a bot changed after it came back", async () => {
      open(text("one", "two", "three"));
      at(0, 0, 1, 3);
      session.dispatch(session.state.tr.deleteSelection());
      await settle(700);
      session.undo();
      await settle(700);
      botWrites({ op: "update", id: idAt(1), set: { text: "two by Mira" } });
      session.receive(news());
      session.redo();
      await settle(700);
      expect(shown()).toContain("two by Mira");
    });

    it.each([["word", / |$/g], ["letter", /(?:)/g]] as const)("never loses a %s of others that nobody deleted, also when everyone writes the same words", async (unit, cut) => {
      const WORDS = ["a", "an", "and", "the", "on", "no"];
      const count = (bold: readonly string[]) => {
        const parts = new Map<string, number>();
        for (const one of unit === "word" ? bold.flatMap((some) => some.split(" ")) : bold.join("").replaceAll(" ", "")) if (one) parts.set(one, (parts.get(one) ?? 0) + 1);
        return parts;
      };
      // Only the words of others are bold.
      const onPage = () => { const bold: string[] = []; session.state.doc.descendants((node) => { if (node.isText && node.marks.some((mark) => mark.type.name === "bold")) bold.push(node.text!); }); return bold; };
      const onServer = (blocks = doc.blocks) => blocks.flatMap((one) => [...(one.text ?? "").matchAll(/\*\*(.+?)\*\*/g)].map((match) => match[1]!));
      for (let seed = 1; seed <= 200; seed += 1) {
        let state = seed * 7919;
        const random = (n: number) => { state = (Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x9e3779b9) >>> 0; return (state >>> 8) % n; };
        const some = () => Array.from({ length: 1 + random(3) }, () => WORDS[random(WORDS.length)]!).join(" ");
        made = 100; mishaps = []; deafness = 0;
        open(text(`**${some()}**`, `**${some()}**`, `**${some()}**`));
        const theirs = count(onServer());
        const missing = (bold: readonly string[]) => { const here = count(bold); return [...theirs].filter(([one, times]) => (here.get(one) ?? 0) < times).map(([one]) => one); };
        const start = (index: number) => { let pos = 0; for (let n = 0; n < index; n += 1) pos += session.state.doc.child(n).nodeSize; return pos; };
        for (let step = 0; step < 30; step += 1) {
          const index = random(session.state.doc.childCount), node = session.state.doc.child(index), deed = random(12);
          const gaps = [...node.textContent.matchAll(cut)].map((match) => match.index);
          const gap = gaps[random(gaps.length)]!;
          const { nodes } = session.state.schema;
          if (deed <= 1) { at(index, gap); type("\n"); }
          else if (deed === 2) { at(index, gap); for (const letter of ` ${some()}`) session.dispatch(session.state.tr.setStoredMarks([]).insertText(letter)); }
          else if (deed === 3) {
            const mine = session.state.schema.text(some());
            const block = [nodes.heading!.create({ id: null, level: 2 }, mine), nodes.bullet!.create({ id: null, indent: 0 }, mine), nodes.divider!.create({ id: null })][random(3)]!;
            session.dispatch(session.state.tr.replaceWith(start(index) + 1 + gap, start(index) + 1 + gap, block));
          }
          else if (deed === 4) run(moveBlock(start(index), random(2) ? 1 : -1));
          else if (deed <= 7) {
            for (let wait = 0; wait < 3; wait += 1) await settle(31_000);
            const block = doc.blocks[random(doc.blocks.length)]!, other = doc.blocks[random(doc.blocks.length)]!, way = random(4);
            if (way === 0 && block.type !== "divider") botWrites({ op: "update", id: block.id, set: { type: "heading", level: 1 } });
            else if (way === 1 && block !== other) botWrites({ op: "move", id: block.id, after: other.id });
            else if (way === 2 && doc.blocks.length > 1) {
              for (const [one, times] of count(onServer([block]))) theirs.set(one, theirs.get(one)! - times);
              botWrites({ op: "delete", id: block.id });
            } else {
              const words = some();
              botWrites({ op: "insert", after: block.id, block: line(`**${words}**`) });
              for (const [one, times] of count([words])) theirs.set(one, (theirs.get(one) ?? 0) + times);
            }
            session.receive(news());
          }
          else if (deed === 8) { mishaps.push(random(2) ? "lost" : "offline"); deafness = random(3); }
          else if (random(3)) session.undo();
          else session.redo();
          if (random(3) === 0) await settle(700);
          expect({ seed, step, missing: missing(onPage()) }).toEqual({ seed, step, missing: [] });
        }
        mishaps = []; deafness = 0;
        for (let wait = 0; wait < 4; wait += 1) await settle(31_000);
        expect({ seed, missing: missing(onServer()) }).toEqual({ seed, missing: [] });
        session.close();
      }
    });

    it("never changes others' blocks, whatever the order", async () => {
      for (let seed = 1; seed <= 150; seed += 1) {
        let state = seed * 7919;
        const random = (n: number) => { state = (Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x9e3779b9) >>> 0; return (state >>> 8) % n; };
        made = 100;
        open(text("alpha", "beta", "gamma"));
        /** What a bot wrote, until the person changes it by hand. */
        const theirs = new Map<string, string>();
        for (let step = 0; step < 40; step += 1) {
          const index = random(session.state.doc.childCount), node = session.state.doc.child(index), deed = random(10);
          const byHand = (...at: number[]) => { for (const one of at) if (one >= 0 && one < session.state.doc.childCount) theirs.delete(ids()[one]!); };
          if (deed <= 1) { byHand(index); at(index, random(node.content.size + 1)); type(`w${step}e`); }
          else if (deed === 2) { byHand(index); at(index, random(node.content.size + 1)); type("\n"); }
          else if (deed === 3) { let pos = 0; for (let n = 0; n < index; n += 1) pos += session.state.doc.child(n).nodeSize; run(moveBlock(pos, random(2) ? 1 : -1)); }
          else if (deed === 4) { let pos = 0; for (let n = 0; n < index; n += 1) pos += session.state.doc.child(n).nodeSize; session.dispatch(session.state.tr.insert(pos, [`a${step}`, `b${step}`, `c${step}`].map((line) => session.state.schema.node("paragraph", { id: null }, session.state.schema.text(line))))); }
          else if (deed <= 6) {
            await settle(700);
            const block = doc.blocks[random(doc.blocks.length)]!, line = `bot${step}`;
            if (deed === 5) botWrites({ op: "update", id: block.id, set: { text: line } });
            else botWrites({ op: "insert", after: block.id, block: { type: "paragraph", text: line } });
            session.receive(news());
            session.state.doc.forEach((one) => { if (one.textContent === line) theirs.set(one.attrs.id as string, line); });
          } else {
            if (random(2)) session.undo(); else session.redo();
            const now = new Map(ids().map((id, at) => [id, shown()[at]]));
            for (const [id, line] of theirs) expect({ seed, step, line: now.get(id) }).toEqual({ seed, step, line });
          }
          expect(new Set(ids()).size).toBe(ids().length);
        }
        await settle(700);
        expect(lines().map(([, line]) => line).filter(Boolean)).toEqual(shown().filter(Boolean));
        session.close();
      }
    });
  });

  it("keeps typing in one block when a bot changes another, and shows the bot's version of the same block", async () => {
    open(text("one", "two"));
    at(0, 3); type("!");
    at(1, 3); type("!");
    botWrites({ op: "update", id: "b1", set: { text: "one, by Mira" } });
    await settle(700);
    expect(lines().map(([, line]) => line)).toEqual(["one, by Mira", "two!"]);
    expect(shown()).toEqual(["one, by Mira", "two!"]);
    expect(session.note).toBe("kept");
    expect([...session.changedByBots(3)]).toEqual(["b1"]);
  });

  describe("the person's words when someone else's version shows", () => {
    const mine = () => session.kept.map((one) => [one.node.textContent, session.state.doc.resolve(underBlock(session.state.doc, one)).index()]);
    /** The person and a bot both change the first block. */
    async function lose(words = "!", bots = "one, by Mira") {
      at(0, session.state.doc.child(0).content.size); type(words);
      botWrites({ op: "update", id: "b1", set: { text: bots } });
      await settle(700);
    }

    it.each([["a bot", bot], ["another window of the person", by], ["a guest", { kind: "guest", id: "guest-1" }]] as const)("are kept when %s changes the paragraph", async (_who, author) => {
      open(text("one", "two"));
      at(0, 3); type("!");
      expect(serverTakes(doc.seq, [{ op: "update", id: "b1", set: { text: "ONE" } }], author).refused).toBeNull();
      await settle(700);
      expect([shown(), mine(), session.note]).toEqual([["ONE", "two"], [["one!", 1]], "kept"]);
    });

    it("stay under the block through more news, and go back in with one Undo of their own", async () => {
      open(text("one", "two"));
      await lose();
      expect([shown(), mine(), session.canUndo]).toEqual([["one, by Mira", "two"], [["one!", 1]], false]);
      botWrites({ op: "update", id: "b1", set: { text: "one, by Mira again" } }, { op: "insert", after: null, block: { type: "paragraph", text: "top" } });
      session.receive(news());
      expect([shown(), mine()]).toEqual([["top", "one, by Mira again", "two"], [["one!", 2]]]);
      session.putBackKept(session.kept[0]!.key);
      expect([shown(), mine(), session.note]).toEqual([["top", "one!", "two"], [], null]);
      type("?");
      await settle(700);
      expect(lines().map(([, line]) => line)).toEqual(["top", "one!?", "two"]);
      expect(doc.blocks[1]!.id).toBe("b1");
      while (session.canUndo) session.undo();
      await settle(700);
      expect(lines().map(([, line]) => line)).toEqual(["top", "one, by Mira again", "two"]);
    });

    it("are all there when they lose twice, and each goes when it is dismissed", async () => {
      open(text("one", "two"));
      await lose();
      await lose("?", "one, by Mira again");
      expect(mine()).toEqual([["one!", 1], ["one, by Mira?", 1]]);
      session.dismissKept(session.kept[0]!.key);
      expect([mine(), session.note]).toEqual([[["one, by Mira?", 1]], "kept"]);
      session.dismissKept(session.kept[0]!.key);
      expect([mine(), session.note, shown()]).toEqual([[], null, ["one, by Mira again", "two"]]);
    });

    it("stay where the block was when it goes, and come back as a block of their own", async () => {
      open(text("one", "two", "three"));
      run(moveBlock(0, 1));
      await settle(700);
      at(1, 3); type("!");
      botWrites({ op: "update", id: "b1", set: { text: "ONE" } });
      await settle(700);
      botWrites({ op: "delete", id: "b1" });
      session.receive(news());
      expect([shown(), mine()]).toEqual([["two", "three"], [["one!", 1]]]);
      session.putBackKept(session.kept[0]!.key);
      await settle(700);
      expect(lines().map(([, line]) => line)).toEqual(["two", "one!", "three"]);
      expect(new Set(ids()).size).toBe(3);
    });

    it("stay under the line that their block was joined into", async () => {
      open(text("zero", "one", "two"));
      at(1, 3); type("!");
      botWrites({ op: "update", id: "b2", set: { text: "ONE" } });
      await settle(700);
      at(1, 0); press("Backspace");
      expect([shown(), mine()]).toEqual([["zeroONE", "two"], [["one!", 1]]]);
    });

    it("stay when the page has no room for them", async () => {
      made = DOCUMENT_LIMITS.blocks;
      open(text(...Array.from({ length: DOCUMENT_LIMITS.blocks }, (_one, index) => `line ${index}`)));
      await lose();
      botWrites({ op: "delete", id: "b1" }, { op: "insert", after: "b2", block: { type: "paragraph", text: "full" } });
      session.receive(news());
      session.putBackKept(session.kept[0]!.key);
      expect([mine(), session.note]).toEqual([[["line 0!", 0]], "limit"]);
    });

    it("are not made of a change without words, nor of a block that was deleted", async () => {
      open(text("one", "two"));
      at(0, 0, 0, 3);
      session.dispatch(session.state.tr.deleteSelection());
      botWrites({ op: "update", id: "b1", set: { text: "one, by Mira" } });
      await settle(700);
      run(deleteBlock(0));
      botWrites({ op: "update", id: "b1", set: { text: "ONE" } });
      await settle(700);
      expect([shown(), mine(), session.note]).toEqual([["ONE", "two"], [], "conflict"]);
    });

    it("wait for the person when the document closes and opens again, also in a block that is new", async () => {
      const kept = new KeptShelf();
      open(text("one"), kept);
      at(0, 3); type("\nnew");
      await settle(700);
      const id = doc.blocks[1]!.id;
      type("!");
      botWrites({ op: "update", id, set: { text: "new, by Mira" } });
      await settle(700);
      session.close();
      open(doc.blocks, kept);
      expect(mine()).toEqual([["new!", 2]]);
      session.dismissKept(session.kept[0]!.key);
      expect(kept.of(doc.id)).toEqual([]);
    });

    it("show on the page that opened before the closed one lost them, and are gone for good once dismissed", async () => {
      const kept = new KeptShelf();
      open(text("one", "two"), kept);
      const closed = session;
      at(0, 3); type("!");
      botWrites({ op: "update", id: "b1", set: { text: "ONE" } });
      slow = true;
      closed.close();
      const { blocks, seq } = doc;
      open(blocks, kept);
      doc = { ...doc, seq };
      session.reopen();
      expect(mine()).toEqual([]);
      await settle();
      expect([mine(), session.note]).toEqual([[["one!", 1]], "kept"]);
      slow = false;
      at(1, 3); type("?");
      botWrites({ op: "update", id: "b2", set: { text: "TWO" } });
      await settle(700);
      expect(mine()).toEqual([["one!", 1], ["two?", 2]]);
      session.dismissKept(session.kept[0]!.key);
      botWrites({ op: "insert", after: null, block: { type: "paragraph", text: "top" } });
      closed.receive(news());
      session.receive(news());
      expect(mine()).toEqual([["two?", 3]]);
      const there = () => closed.kept.map((one) => one.node.textContent);
      expect(there()).toEqual(["one!"]);
      closed.reopen();
      expect(there()).toEqual(["two?"]);
      closed.close();
      session.dismissKept(session.kept[0]!.key);
      expect(there()).toEqual(["two?"]);
    });

    it("find their place again on a page that changed while the document was closed", async () => {
      const kept = new KeptShelf();
      open(text("one", "two", "three"), kept);
      at(2, 5); type("!");
      botWrites({ op: "update", id: "b3", set: { text: "THREE" } });
      await settle(700);
      session.close();
      const [first, , third] = doc.blocks;
      open([third!, first!], kept);
      expect(mine()).toEqual([["three!", 1]]);
      session.close();
      open([first!], kept);
      expect(mine()).toEqual([["three!", 1]]);
    });

    it("keep their place when lines above change after their block is gone", async () => {
      open(text("one", "two", "three"));
      at(1, 3); type("!");
      botWrites({ op: "update", id: "b2", set: { text: "TWO" } });
      await settle(700);
      botWrites({ op: "delete", id: "b2" });
      session.receive(news());
      at(0, 3); type(" and more\nnew");
      expect([shown(), mine()]).toEqual([["one and more", "new", "three"], [["two!", 2]]]);
    });

    it("go back in as one change, apart from what is typed before and after", async () => {
      open(text("one", "two"));
      await lose();
      type(" ok");
      session.putBackKept(session.kept[0]!.key);
      type("?");
      session.undo();
      expect(shown()[0]).toBe("one!");
      session.undo();
      expect(shown()[0]).toBe("one, by Mira ok");
    });

    it("show once when the same words lose again", async () => {
      open(text("one"));
      await lose();
      session.dispatch(session.state.tr.insertText("one!", 1, session.state.doc.content.size - 1));
      botWrites({ op: "update", id: "b1", set: { text: "ONE" } });
      await settle(700);
      expect(mine()).toEqual([["one!", 1]]);
    });
  });

  it("keeps new blocks when someone else changed the block before them", async () => {
    open(text("one"));
    at(0, 3); type("!\na whole new paragraph\nand one more");
    botWrites({ op: "update", id: "b1", set: { text: "one, by Mira" } });
    await settle(700);
    expect(lines().map(([, line]) => line)).toEqual(["one, by Mira", "a whole new paragraph", "and one more"]);
  });

  it("saves a table over a newer one only when nobody else changed it", async () => {
    open([block("b1", 2, { type: "table", rows: [["Name", "Role"], ["Ada", ""]] })]);
    session.dispatch(session.state.tr.insertText("Who", 3, 7));
    botWrites({ op: "update", id: "b1", set: { rows: [["Name", "Team"], ["Ada", "Ops"]] } });
    await settle(700);
    expect(doc.blocks[0]!.rows).toEqual([["Name", "Team"], ["Ada", "Ops"]]);
    expect(session.kept.map((one) => one.node.textContent)).toEqual(["WhoRoleAda"]);
    expect(session.note).toBe("kept");
  });

  it("keeps one copy of a new block when the news comes before the answer", async () => {
    slow = true;
    open(text("one"));
    at(0, 3); type("\ntwo");
    await vi.advanceTimersByTimeAsync(700);
    const before = doc;
    serverTakes(3, writes[0]!.ops);
    const early = doc;
    doc = before; made = 100;
    session.receive(early);
    expect(shown()).toEqual(["one", "two"]);
    type("!");
    await settle(0);
    await settle(700);
    expect(lines().map(([, line]) => line)).toEqual(["one", "two!"]);
  });

  it("keeps everything typed through a lost connection, and makes no block twice", async () => {
    open(text("one"));
    mishaps = ["lost", "offline"];
    at(0, 3); type("\ntwo");
    await settle(700);
    expect(session.note).toBe("failed");
    type("!");
    await settle(700);
    await settle(10_000);
    expect(lines().map(([, line]) => line)).toEqual(["one", "two!"]);
    expect(session.note).toBeNull();
    expect(session.saving).toBe(false);
  });

  for (const mishap of ["offline", "lost"] as const) {
    for (const [what, blocks] of [["an empty document", []], ["a document that holds only a divider", [block("b1", 1, { type: "divider" })]]] as const) {
      it(`keeps the first text of ${what} when its save fails (${mishap})`, async () => {
        open([...blocks]);
        if (blocks.length) run(insertBlock({ type: "paragraph" }));
        mishaps = [mishap, "offline", "offline"];
        type("first words");
        await settle(700);
        expect(session.note).toBe("failed");
        expect(shown().filter(Boolean)).toEqual(["first words"]);
        type(" and more");
        await settle(60_000);
        expect(lines()).toEqual([...blocks.map((one) => [one.type, ""]), ["paragraph", "first words and more"]]);
        expect(session.note).toBeNull();
      });
    }

    it(`keeps pasted Markdown when its save fails (${mishap})`, async () => {
      open(text("one", ""));
      mishaps = [mishap, "offline"];
      at(1, 0);
      session.dispatch(session.state.tr.replaceSelection(pastedBlocks(pastedText("# Title\nA line\n- an item\nThe end", session.state.selection.$from, false), () => false)));
      await settle(700);
      expect(session.note).toBe("failed");
      expect(shown()).toEqual(["one", "Title", "A line", "an item", "The end"]);
      type("!");
      await settle(60_000);
      expect(lines()).toEqual([["paragraph", "one"], ["heading", "Title"], ["paragraph", "A line"], ["bullet", "an item"], ["paragraph", "The end!"]]);
    });
  }

  it("keeps text joined into a block that a bot deleted meanwhile, and writes it once", async () => {
    open(text("one", "two", "three"));
    mishaps = ["offline"];
    at(1, 0); press("Backspace");
    expect(shown()).toEqual(["onetwo", "three"]);
    await settle(700);
    botWrites({ op: "delete", id: "b1" });
    await settle(60_000);
    expect(lines().map(([, line]) => line)).toEqual(["onetwo", "three"]);
    expect(shown()).toEqual(["onetwo", "three"]);
  });

  it.each(["kept", "restored"])("saves all that is typed after a deleted block came back beside the text the person kept, and they deleted the %s one", async (copy) => {
    open(text("one", "two", "three"));
    at(1, 3); type(" and more");
    const deleted = doc.blocks[1]!;
    botWrites({ op: "delete", id: "b2" });
    await settle(700);
    expect(shown()).toEqual(["one", "two and more", "three"]);
    // Undo in the change bar brings the block back under its old id.
    doc = { ...doc, seq: doc.seq + 1, blocks: [doc.blocks[0]!, { ...deleted, seq: doc.seq + 1 }, ...doc.blocks.slice(1)] };
    session.receive(news());
    await settle(700);
    expect(shown()).toEqual(["one", "two", "two and more", "three"]);
    expect(lines().map(([, line]) => line)).toEqual(shown());
    at(copy === "kept" ? 2 : 1, 0);
    run(deleteBlock(session.state.selection.from - 1));
    await settle(700);
    at(2, 5); type(" and the end");
    await settle(700);
    expect(session.note).toBeNull();
    expect(shown()).toEqual(["one", copy === "kept" ? "two" : "two and more", "three and the end"]);
    expect(lines().map(([, line]) => line)).toEqual(shown());
  });

  it("does not send a refused document again until the person changes it", async () => {
    open(text("one"));
    mishaps = ["too big"];
    at(0, 3); type("!");
    await settle(700);
    expect(session.note).toBe("refused");
    await settle(60_000);
    expect(writes).toHaveLength(1);
    expect(shown()).toEqual(["one!"]);
    type("?");
    await settle(700);
    expect(lines().map(([, line]) => line)).toEqual(["one!?"]);
  });

  it.each([["changes it", () => type("?"), "one!?"], ["takes it back", () => session.undo(), "one"]] as const)("says that a refused change is not saved until the person %s", async (_what, act, line) => {
    open(text("one"));
    mishaps = ["too big"];
    at(0, 3); type("!");
    await settle(700);
    expect([session.note, shown(), lines()]).toEqual(["refused", ["one!"], [["paragraph", "one"]]]);
    act();
    await settle(700);
    expect([session.note, shown(), lines()]).toEqual([null, [line], [["paragraph", line]]]);
  });

  it("does not go back to older text when a save that the page gave up on arrives after a newer one", async () => {
    const store = openDocumentStore(":memory:");
    const { id } = store.create({ threadId: "t", title: "Brief", creator: by })!;
    store.write(id, { author: by, base: 0, ops: [{ op: "insert", block: { type: "paragraph", text: "Plan" } }] });
    const deliver = (seq: number, ops: readonly DocumentOp[], key?: string) => {
      const answer = store.write(id, { author: by, base: seq, ops, ...(key ? { key } : {}) });
      return { doc: store.get(id, by)!, added: answer.ok ? answer.added : [], refused: answer.ok ? null : answer.code === "refused" ? answer.refused : [] };
    };
    const late: (() => void)[] = [];
    let cut = true;
    const page = () => new DocumentSession(store.get(id, by)!, {
      write: async (seq, ops, _title, key) => {
        if (!cut) return deliver(seq, ops, key);
        cut = false;
        late.push(() => { deliver(seq, ops, key); });
        throw new Error("offline");
      },
      read: async () => store.get(id, by)!,
      saved: () => {},
      upload: () => Promise.reject(new Error("no pictures here")),
    });
    const words = () => store.get(id)!.blocks.map((one) => one.text);
    session = page();
    at(0, 4);
    type(" A");
    await settle(700);
    type(" and B");
    await settle(4_000);
    expect(words()).toEqual(["Plan A and B"]);
    late.shift()!();
    expect(words()).toEqual(["Plan A and B"]);
    session.receive(store.get(id, by)!);
    expect(shown()).toEqual(["Plan A and B"]);

    const first = session;
    session = page();
    at(0, 12);
    type(" and C");
    await settle(700);
    expect(words()).toEqual(["Plan A and B and C"]);
    first.receive(store.get(id, by)!);
    session.close();
    session = first;
    at(0, 0);
    type("My ");
    await settle(700);
    expect(words()).toEqual(["My Plan A and B and C"]);
    store.close();
  });

  describe("saves that arrive late", () => {
    /** Pages of one person on the real store, over a network that decides what becomes of each save. */
    function network() {
      const store = openDocumentStore(":memory:");
      const { id } = store.create({ threadId: "t", title: "Brief", creator: by })!;
      store.write(id, { author: by, base: 0, ops: [{ op: "insert", block: { type: "paragraph", text: "one" } }] });
      const late: (() => void)[] = [], fates: ("answered" | "late" | "gone" | "unanswered")[] = [];
      /** Run as the next write reaches the server. */
      const before: (() => void)[] = [];
      let deaf = 0;
      const read = async () => { if (deaf) { deaf -= 1; throw new Error("offline"); } return store.get(id, by)!; };
      const page = () => new DocumentSession(store.get(id, by)!, {
        write: async (seq, ops, title, key) => {
          const deliver = () => {
            before.shift()?.();
            const answer = store.write(id, { author: by, base: seq, ops, ...(key ? { key } : {}), ...(title ? { title } : {}) });
            return { doc: store.get(id)!, added: answer.ok ? answer.added : [], refused: answer.ok ? null : answer.code === "refused" ? answer.refused : [] };
          };
          const fate = fates.shift() ?? "answered";
          if (fate === "answered") return deliver();
          if (fate === "late") late.push(deliver);
          if (fate === "unanswered") deliver();
          throw new Error("offline");
        },
        read,
        saved: () => {},
        upload: () => Promise.reject(new Error("no pictures here")),
      });
      return { store, id, late, fates, before, page, read, miss: (reads: number) => { deaf = reads; }, words: () => store.get(id)!.blocks.map((one) => one.text) };
    }

    it.each([
      ["the first arrives", ["late", "gone"], [0]],
      ["the first of three arrives", ["late", "gone", "gone"], [0]],
      ["the second of three arrives", ["gone", "late", "gone"], [0]],
      ["both arrive in order", ["late", "late"], [0, 1]],
      ["both arrive the other way round", ["late", "late"], [1, 0]],
    ] as const)("make no new block twice when saves in a row are cut and %s", async (_name, cut, arrivals) => {
      const { store, late, fates, page, words } = network();
      session = page();
      fates.push(...cut);
      at(0, 3); type("\nnew line");
      await settle(700);
      for (let wait = 1; wait < cut.length; wait += 1) { type("!"); await settle(wait === 1 ? 3_000 : 6_000); }
      expect(words()).toEqual(["one"]);
      for (const index of arrivals) late[index]!();
      type("?");
      await settle(60_000);
      const wanted = ["one", `new line${"!".repeat(cut.length - 1)}?`];
      expect([words(), shown(), session.saving]).toEqual([wanted, wanted, false]);
      session.close();
      store.close();
    });

    it("take back a new block that Undo removed before its save arrived", async () => {
      const { store, late, fates, page, words, read } = network();
      session = page();
      fates.push("late");
      at(0, 3); type("\nnew line");
      await settle(700);
      while (session.canUndo) session.undo();
      await settle(4_000);
      late[0]!();
      expect(words()).toEqual(["one", "new line"]);
      session.receive(await read());
      await settle(700);
      expect([words(), shown()]).toEqual([["one"], ["one"]]);
      session.close();
      store.close();
    });

    it.each(["save", "title"] as const)("are known apart from the same line of someone else when they arrive just before the next %s", async (next) => {
      const { store, id, late, fates, before, page, words } = network();
      session = page();
      fates.push("late");
      at(0, 3); type("\nsame");
      await settle(700);
      before.push(() => {
        store.write(id, { author: eve, base: 1, ops: [{ op: "insert", after: null, block: { type: "paragraph", text: "same" } }] });
        late[0]!();
      });
      if (next === "save") type("!");
      else { while (session.canUndo) session.undo(); await session.rename("Plan", 1); }
      await settle(60_000);
      const lines = store.get(id)!.blocks.map((one) => [one.text, one.by.id]);
      expect(lines.toSorted()).toEqual(next === "save" ? [["one", "p"], ["same!", "p"], ["same", "eve"]] : [["one", "p"], ["same", "eve"]]);
      expect(shown()).toEqual(words());
      session.close();
      store.close();
    });

    it("still say that a title was refused when the read after it fails", async () => {
      const { store, id, fates, page, miss } = network();
      session = page();
      fates.push("gone");
      at(0, 3); type("!");
      await settle(700);
      session.undo();
      await settle(4_000);
      store.write(id, { author: eve, base: 1, title: "Eve's", ops: [] });
      miss(1);
      expect(await session.rename("Mine", 1)).toBe(false);
      await settle(60_000);
      expect([session.note, store.get(id)!.title]).toEqual(["conflict", "Eve's"]);
      session.close();
      store.close();
    });

    it.each([["names saves", []], ["does not name them", null]] as const)("are not seen in a bot's text once a read of a server that %s was without them", async (_name, named) => {
      saves = named && [...named];
      open(text("one", "two"));
      mishaps = ["offline"];
      at(0, 3); type("!");
      await settle(700);
      session.undo();
      botWrites({ op: "update", id: "b2", set: { text: "two by Mira" } });
      await settle(4_000);
      for (let n = 0; n < 150; n += 1) botWrites({ op: "update", id: "b2", set: { text: `two ${n}` } });
      session.receive(news());
      for (let n = 0; n < 100; n += 1) botWrites({ op: "update", id: "b2", set: { text: `two ${n}` } });
      botWrites({ op: "update", id: "b1", set: { text: "one!" } });
      session.receive(news());
      await settle(60_000);
      expect([shown(), lines().map(([, line]) => line)]).toEqual([["one!", "two 99"], ["one!", "two 99"]]);
    });

    it("lose no word, on two pages of one person that type in the same line, whatever arrives when", async () => {
      for (let seed = 1; seed <= 40; seed += 1) {
        let state = seed * 7919;
        const random = (n: number) => { state = (Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x9e3779b9) >>> 0; return (state >>> 8) % n; };
        const { store, late, fates, page, read, words } = network();
        const pages = [page(), page()], typed: string[] = [];
        for (let step = 0; step < 24; step += 1) {
          session = pages[random(2)]!;
          const deed = random(5);
          if (deed <= 2) { at(0, session.state.doc.child(0).content.size); typed.push(` w${step}e`); type(` w${step}e`); }
          else if (deed === 3) fates.push((["late", "gone", "unanswered"] as const)[random(3)]!);
          else if (late.length) late.splice(random(late.length), 1)[0]!();
          await settle(random(1_500));
          if (random(3) === 0) session.receive(await read());
        }
        fates.length = 0;
        for (const deliver of late.splice(0)) { deliver(); await settle(random(700)); }
        for (let wait = 0; wait < 3; wait += 1) { for (const one of pages) one.receive(await read()); await settle(31_000); }
        const there = [...words(), ...pages.flatMap((one) => one.kept.map((version) => version.node.textContent))].join("|");
        expect({ seed, gone: typed.filter((word) => !there.includes(word)) }).toEqual({ seed, gone: [] });
        for (session of pages) { expect({ seed, lines: shown() }).toEqual({ seed, lines: words() }); session.close(); }
        store.close();
      }
    });

    it("leave each line once, on two pages of one person beside a bot, whatever arrives when", async () => {
      for (let seed = 1; seed <= 60; seed += 1) {
        let state = seed * 7919;
        const random = (n: number) => { state = (Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x9e3779b9) >>> 0; return (state >>> 8) % n; };
        const { store, id, late, fates, page, read, words } = network();
        const pages = [page(), page()];
        const typed: string[] = [];
        for (let step = 0; step < 30; step += 1) {
          session = pages[random(2)]!;
          const deed = random(7);
          if (deed <= 2) { const index = random(session.state.doc.childCount); at(index, session.state.doc.child(index).content.size); typed.push(`w${step}e`); type(`\nw${step}e`); }
          else if (deed === 3) store.write(id, { author: bot, base: store.get(id)!.seq, ops: [{ op: "insert", block: { type: "bullet", text: `bot${step}` } }] });
          else if (deed === 4) fates.push((["late", "gone", "unanswered"] as const)[random(3)]!);
          else if (deed === 5) { if (late.length) late.splice(random(late.length), 1)[0]!(); }
          else session.undo();
          await settle(random(4_000));
          if (random(3) === 0) session.receive(await read());
        }
        fates.length = 0;
        for (const deliver of late.splice(0)) { deliver(); await settle(random(700)); }
        for (let wait = 0; wait < 3; wait += 1) { for (const one of pages) one.receive(await read()); await settle(31_000); }
        for (const word of typed) expect(words().filter((line) => line === word).length, `${seed} ${word}`).toBeLessThanOrEqual(1);
        for (session of pages) { expect({ seed, lines: shown() }).toEqual({ seed, lines: words() }); session.close(); }
        store.close();
      }
    });
  });

  it("renames from the change the person began typing at, not the newest", async () => {
    open(text("one"));
    await session.rename("New title", 1);
    expect(writes).toEqual([{ seq: 1, ops: [], title: "New title" }]);
  });

  it("sends what is typed when the page closes", async () => {
    open();
    type("last words");
    session.close();
    await settle(0);
    expect(lines()).toEqual([["paragraph", "last words"]]);
  });

  it("never rewrites a block the person did not touch", async () => {
    open(text("odd *  markdown __here_ \\ \\*", "two"));
    at(1, 3); type("!");
    await settle(700);
    expect(writes[0]!.ops).toEqual([{ op: "update", id: "b2", set: { text: "two!" } }]);
  });

  it("ends with the server's document after any mix of edits, a bot's changes and lost answers", async () => {
    for (let seed = 1; seed <= 60; seed += 1) {
      let state = seed * 7919;
      const random = (n: number) => { state = (Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x9e3779b9) >>> 0; return (state >>> 8) % n; };
      made = 100; writes = []; mishaps = []; saves = [];
      open(text("alpha", "beta", "gamma", "delta"));
      const typed: string[] = [];
      for (let step = 0; step < 40; step += 1) {
        const count = session.state.doc.childCount, index = random(count), size = session.state.doc.child(index).content.size;
        const deed = random(9);
        if (deed <= 2) { at(index, random(size + 1)); const word = `w${step}e`; typed.push(word); type(word); }
        else if (deed === 3) { at(index, random(size + 1)); type("\n"); }
        else if (deed === 4) { let pos = 0; for (let n = 0; n < index; n += 1) pos += session.state.doc.child(n).nodeSize; run(moveBlock(pos, random(2) ? 1 : -1)); }
        else if (deed === 5) botWrites({ op: "insert", after: doc.blocks.length ? doc.blocks[random(doc.blocks.length)]!.id : null, block: { type: "bullet", text: `bot${step}` } });
        else if (deed === 6 && doc.blocks.length > 1) botWrites({ op: "move", id: doc.blocks[0]!.id, after: doc.blocks.at(-1)!.id });
        else if (deed === 7) { mishaps.push(random(2) ? "lost" : "offline"); deafness = random(3); }
        else if (random(2)) session.undo();
        else session.redo();
        // The bot only adds and moves blocks here, so no save and no news may take a letter of the rest.
        const letters = () => [...shown().join("|").replace(/bot\d+/g, "").replaceAll("|", "")];
        const lost = letters();
        if (random(3) === 0) { await settle(random(900)); if (random(2)) session.receive(news()); }
        for (const letter of letters()) { const found = lost.indexOf(letter); if (found >= 0) lost.splice(found, 1); }
        expect({ seed, step, lost }).toEqual({ seed, step, lost: [] });
      }
      mishaps = []; deafness = 0;
      for (let wait = 0; wait < 4; wait += 1) await settle(31_000);
      session.receive(news());
      const local = shown().filter(Boolean), remote = doc.blocks.map((one) => one.text ?? "").filter(Boolean);
      expect({ seed, lines: local }).toEqual({ seed, lines: remote });
      expect(new Set(ids()).size).toBe(ids().length);
      expect(documentMarkdown(doc).split("bot").length).toBeGreaterThan(0);
      for (const word of typed) expect(remote.join("\n").split(word).length, `${seed} ${word}`).toBeLessThanOrEqual(2);
      session.close();
    }
  });
});
