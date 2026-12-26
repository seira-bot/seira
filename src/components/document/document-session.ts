import { baseKeymap } from "prosemirror-commands";
import { closeHistory, redo, redoDepth, undo, undoDepth } from "prosemirror-history";
import { keymap } from "prosemirror-keymap";
import type { Node } from "prosemirror-model";
import { EditorState, Plugin, type Command, type Transaction } from "prosemirror-state";
import { ReplaceStep } from "prosemirror-transform";
import { tableEditing } from "prosemirror-tables";

import type { DocumentBlockContent, DocumentOp, DocumentState } from "../../../shared/document";
import { DOCUMENT_LIMITS, documentSaveKey } from "../../../shared/document";
import { randomUuid } from "@/lib/random-uuid";
import { blockCommands, insertPictures, slashMenu, typingShortcuts } from "./document-commands";
import { keepHistory, ownHistory } from "./document-history";
import { KeptShelf, followKept, putBack, type KeptVersion } from "./document-kept";
import { N, blockContent, blocksOf, documentSchema, isBlank, sameBlock } from "./document-schema";
import { afterOps, changesFrom, rebase, sameContent, savedBlocks, standing, type SavedBlock } from "./document-sync";

export type EditorNote = "conflict" | "kept" | "refused" | "failed" | "limit" | "picture" | "pictureSize" | null;
export type WriteAnswer = { doc: DocumentState; added: string[]; refused: { id?: string; code: string }[] | null };
export interface SessionServer {
  /** `key` names this write in the `saves` of a later read, so the page knows it even when the answer gets lost. */
  write(seq: number, ops: readonly DocumentOp[], title?: string, key?: string): Promise<WriteAnswer>;
  read(): Promise<DocumentState>;
  upload(file: File): Promise<DocumentBlockContent>;
  /** The server took a write or sent a newer document. */
  saved(doc: DocumentState): void;
}

/** `seq`: the newest change of the document that is known to be without this write. */
interface LostWrite { key: string; seq: number; ops: readonly DocumentOp[]; added: string[]; nodes: ReadonlyMap<string, Node> }

const TYPING_MS = 600;
const RETRY_MS = [3_000, 6_000, 12_000, 30_000];
const REMOTE = "document-remote";

/** Every block has an id of its own: a new one gets an id here, and so does the second half of a split. */
function ownIds(fresh: () => string): Plugin {
  return new Plugin({
    appendTransaction(transactions, _before, state) {
      if (!transactions.some((tr) => tr.docChanged)) return null;
      const seen = new Set<string>();
      let tr: Transaction | null = null;
      state.doc.forEach((node, offset) => {
        const id = node.attrs.id as string | null;
        if (id && !seen.has(id)) return void seen.add(id);
        const next = fresh();
        seen.add(next);
        tr = (tr ?? state.tr).setNodeAttribute(offset, "id", next);
      });
      return tr;
    },
  });
}

/** What the server would refuse for its size is stopped here, so the rest of the page still saves. */
function withinLimits(over: () => void): Plugin {
  const L = DOCUMENT_LIMITS;
  const fits = (node: Node): boolean => {
    if (node.type !== N.table) return node.content.size <= (node.type === N.image ? L.caption : L.text);
    let ok = node.childCount <= L.tableRows && node.child(0).childCount <= L.tableColumns;
    node.descendants((one) => { if (one.type === N.table_cell && one.content.size > L.cell) ok = false; return ok && one.type !== N.table_cell; });
    return ok;
  };
  return new Plugin({
    filterTransaction(tr, state) {
      if (!tr.docChanged || tr.getMeta(REMOTE)) return true;
      const before = new Set(blocksOf(state.doc));
      const grew = tr.doc.childCount > state.doc.childCount && tr.doc.childCount > L.blocks;
      const pictures = (doc: Node) => blocksOf(doc).filter((node) => node.type === N.image).length;
      const crowded = pictures(tr.doc) > L.pictures && pictures(tr.doc) > pictures(state.doc);
      if (!grew && !crowded && blocksOf(tr.doc).every((node) => before.has(node) || fits(node))) return true;
      over();
      return false;
    },
  });
}

/** Turns the document in the editor into `target`, block by block, so the caret and an unfinished word stay. */
function showBlocks(state: EditorState, target: readonly Node[]): Transaction | null {
  const now = blocksOf(state.doc), wanted = target.length ? target : [N.paragraph!.create({ id: null })];
  if (now.length === wanted.length && now.every((node, index) => node.attrs.id === wanted[index]!.attrs.id && sameBlock(node, wanted[index]!))) return null;
  if (!target.length && isBlank(state.doc)) return null;
  const tr = state.tr;
  const kept = standing(now, wanted);
  if (!kept.size) return tr.replaceWith(0, state.doc.content.size, wanted);
  let end = state.doc.content.size;
  for (const node of [...now].reverse()) {
    const start = end - node.nodeSize;
    if (!kept.has(node.attrs.id as string)) tr.delete(start, end);
    end = start;
  }
  let at = 0;
  for (const next of wanted) {
    const here = kept.has(next.attrs.id as string) ? tr.doc.nodeAt(at) : null;
    if (!here) tr.insert(at, next);
    else if (!sameBlock(here, next)) {
      if (here.type === next.type) {
        const start = here.content.findDiffStart(next.content), stop = here.content.findDiffEnd(next.content);
        if (start !== null && stop) {
          const overlap = Math.max(0, start - Math.min(stop.a, stop.b));
          const step = new ReplaceStep(at + 1 + start, at + 1 + stop.a + overlap, next.slice(start, stop.b + overlap));
          if (tr.maybeStep(step).failed) tr.replaceWith(at + 1, at + 1 + here.content.size, next.content);
        }
        if (!here.hasMarkup(next.type, next.attrs)) tr.setNodeMarkup(at, undefined, next.attrs);
      } else tr.replaceWith(at, at + here.nodeSize, next);
    }
    at += next.nodeSize;
  }
  return tr;
}

/** One open document: what the person sees and types, the saved document under it, and the writes between the two. The
 * difference between them is what is not saved yet, so nothing typed can get lost between two queues. */
export class DocumentSession {
  state: EditorState;
  note: EditorNote = null;
  /** The person's own versions of blocks that show someone else's now, until the person chooses what happens to them. */
  kept: readonly KeptVersion[] = [];
  /** Where these outlive this page. */
  private readonly shelf: KeptShelf;
  private unhear: (() => void) | null = null;
  private seq: number;
  private server: SessionServer;
  private listeners = new Set<() => void>();
  private view: { show(state: EditorState): void; composing(): boolean } | null = null;
  private serverIds = new Map<string, string>();
  private localIds = new Map<string, string>();
  private made = 0;
  private fresh = () => `new${++this.made}`;
  private busy: Promise<unknown> | null = null;
  private waiting: DocumentState | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private failures = 0;
  /** Names this page in the keys of its saves. */
  private readonly page = randomUuid();
  private saves = 0;
  /** The writes since the last answered one whose answer never came, oldest first. The server takes one of them at most, and
   * that can be any of them, also long after the page sent the next one. */
  private unsure: LostWrite[] = [];
  /** The document the server refused as a whole. It goes again only once the person changes it. */
  private refusedDoc: Node | null = null;
  /** The title that the person typed and the server has not answered for. */
  private title: { title: string; base: number } | null = null;
  private closed = false;

  readonly documentId: string;
  /** The pictures this document keeps, also those a person took out of it a moment ago. */
  private pictures = new Set<string>();
  private savedList: SavedBlock[] = [];
  /** The saved document under the page. */
  private get base(): SavedBlock[] { return this.savedList; }
  private set base(blocks: SavedBlock[]) {
    this.savedList = blocks;
    for (const { content } of blocks) if (content.attachment) this.pictures.add(content.attachment);
  }

  constructor(doc: DocumentState, server: SessionServer, options: { plugins?: Plugin[]; kept?: KeptShelf } = {}) {
    this.server = server;
    this.documentId = doc.id;
    this.seq = doc.seq;
    this.base = savedBlocks(doc.blocks, (id) => id);
    this.state = EditorState.create({
      schema: documentSchema,
      doc: documentSchema.node("doc", null, this.base.length ? this.base.map((block) => block.node) : [N.paragraph!.create({ id: this.fresh() })]),
      plugins: [
        ...(options.plugins ?? []),
        typingShortcuts(),
        tableEditing(),
        keymap(blockCommands),
        keymap({ "Mod-z": undo, "Mod-y": redo, "Shift-Mod-z": redo }),
        keymap(baseKeymap),
        ownHistory,
        slashMenu,
        ownIds(this.fresh),
        withinLimits(() => { this.note = "limit"; }),
      ],
    });
    this.shelf = options.kept ?? new KeptShelf();
    this.kept = followKept(this.shelf.of(doc.id), this.state.doc);
  }

  subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  private tell() { for (const listener of this.listeners) listener(); }

  /** The view that shows this document. Only one at a time. */
  attach(view: { show(state: EditorState): void; composing(): boolean }): () => void {
    this.view = view;
    return () => { if (this.view === view) this.view = null; };
  }
  /** The keyboard's word is done, so news that waited for it can show. */
  composed = (): void => { const news = this.waiting; if (news && !this.busy) { this.waiting = null; this.receive(news); } };

  dispatch = (tr: Transaction): void => {
    const before = this.state.doc;
    this.state = this.state.apply(tr);
    if (this.state.doc !== before && this.kept.length) this.keep(followKept(this.kept, this.state.doc, tr.mapping));
    this.view?.show(this.state);
    if (tr.docChanged && !tr.getMeta(REMOTE)) this.schedule(TYPING_MS);
    this.tell();
  };

  run(command: Command): boolean { return command(this.state, this.dispatch); }
  undo = (): void => { this.run(undo); };
  redo = (): void => { this.run(redo); };
  get canUndo(): boolean { return undoDepth(this.state) > 0; }
  get canRedo(): boolean { return redoDepth(this.state) > 0; }

  private pending() {
    if (!this.base.length && isBlank(this.state.doc)) return { ops: [], added: [] };
    return changesFrom(this.base, blocksOf(this.state.doc));
  }
  private get refused() { return this.refusedDoc !== null && this.refusedDoc.eq(this.state.doc); }
  /** Something is on its way to the server or waits to go. */
  get saving(): boolean { return this.busy !== null || (!this.refused && this.note !== "failed" && this.pending().ops.length > 0); }
  /** The ids that the server and the bots use for these blocks. A block that is not saved yet has none. */
  savedIds(ids: readonly string[]): string[] {
    const known = new Set(this.base.map((block) => block.id));
    return ids.filter((id) => known.has(id)).map(this.toServer);
  }
  /** Blocks that a bot changed after this change of the document. */
  changedByBots(since: number): Set<string> {
    return new Set(this.base.filter((block) => block.by?.kind === "bot" && block.seq > since).map((block) => block.id));
  }
  hasPicture = (attachment: string): boolean => this.pictures.has(attachment);
  /** Pictures on their way to the server. */
  uploading = 0;
  /** Settles once those pictures are in the document. */
  private adding: Promise<void> = Promise.resolve();

  /** Stores the files and puts them in at this block, wherever it is by then. */
  addPictures(files: readonly File[], blockId: string): Promise<void> {
    const added = this.storePictures(files, blockId);
    this.adding = Promise.allSettled([this.adding, added]).then(() => {});
    return added;
  }

  private async storePictures(files: readonly File[], blockId: string): Promise<void> {
    this.uploading += files.length;
    this.tell();
    const stored: DocumentBlockContent[] = [];
    for (const file of files) {
      try {
        const picture = await this.server.upload(file);
        this.pictures.add(picture.attachment!);
        stored.push(picture);
      } catch (error) {
        this.note = (error as { status?: unknown }).status === 413 ? "pictureSize" : "picture";
      }
      this.uploading -= 1;
      this.tell();
    }
    if (stored.length) this.run(insertPictures(blockId, stored));
  }
  private keep(kept: readonly KeptVersion[]): void {
    const was = this.kept;
    this.kept = kept;
    this.shelf.change(this.documentId, was, kept.map((one) => ({ ...one, id: this.toServer(one.id) })));
    if (!kept.length && this.note === "kept") this.note = null;
  }
  /** Another page of this document kept or dropped something. */
  private hearKept = (): void => {
    const shelf = this.shelf.of(this.documentId), mine = new Map(this.kept.map((one) => [one.key, one]));
    if (shelf.length === mine.size && shelf.every((one) => mine.has(one.key))) return;
    this.kept = followKept(shelf.map((one) => mine.get(one.key) ?? { ...one, id: this.toLocal(one.id) }), this.state.doc);
    if (shelf.some((one) => !mine.has(one.key))) this.note = "kept";
    else if (!shelf.length && this.note === "kept") this.note = null;
    this.tell();
  };
  dismissKept = (key: string): void => { this.keep(this.kept.filter((one) => one.key !== key)); this.tell(); };
  /** The page takes nothing that is over the document's limits. The version then stays where it is. */
  putBackKept = (key: string): void => {
    const version = this.kept.find((one) => one.key === key), before = this.state.doc;
    if (!version) return;
    this.dispatch(putBack(this.state.tr, version));
    if (this.state.doc === before) return;
    // What is typed next is a change of its own for Undo.
    this.dispatch(closeHistory(this.state.tr));
    this.dismissKept(key);
  };
  clearNote = (): void => { this.note = null; this.tell(); };

  private toServer = (id: string) => this.serverIds.get(id) ?? id;
  /** The page's id for a block of the server. A block that was deleted there can come back after the page saved its text as
   * a new block. That one keeps the id on the page, so the one that comes back gets another. */
  private toLocal = (id: string): string => {
    const known = this.localIds.get(id);
    if (known !== undefined || !this.serverIds.has(id)) return known ?? id;
    const local = this.fresh();
    this.name(local, id);
    return local;
  };
  private name(local: string, server: string) {
    const old = this.serverIds.get(local);
    if (old) this.localIds.delete(old);
    this.serverIds.set(local, server);
    this.localIds.set(server, local);
  }

  /** A document from the server: the answer of a write, or news of a change made elsewhere. */
  receive(doc: DocumentState): void {
    if (doc.seq <= this.seq) return;
    if (this.busy || this.view?.composing()) { if (!this.waiting || doc.seq > this.waiting.seq) this.waiting = doc; return; }
    this.take(doc);
  }

  private take(doc: DocumentState): void {
    this.recognise(doc);
    const now = !this.base.length && isBlank(this.state.doc) ? [] : blocksOf(this.state.doc);
    const newer = savedBlocks(doc.blocks, this.toLocal, new Map(this.base.map((block) => [block.id, block])));
    const { blocks, conflict, lost } = rebase(this.base, now, newer);
    const tr = showBlocks(this.state, blocks), news = tr && keepHistory(this.state, tr).setMeta("addToHistory", false).setMeta(REMOTE, true);
    this.base = newer;
    this.seq = doc.seq;
    if (conflict) this.note = lost.length ? "kept" : "conflict";
    const there = new Map(newer.map((block) => [block.id, block.node]));
    const again = (node: Node) => this.kept.some((one) => one.id === node.attrs.id && sameBlock(one.node, node));
    const kept = [...this.kept, ...lost.filter((node) => !again(node)).map((node) => ({ key: randomUuid(), id: node.attrs.id as string, node, pos: 0 }))].filter((one) => !sameBlock(one.node, there.get(one.id) ?? N.paragraph!.create()));
    if (kept.length || this.kept.length) this.keep(followKept(kept, this.state.doc));
    if (news) this.dispatch(news);
    else this.tell();
    if (this.pending().ops.length) this.schedule(TYPING_MS);
  }

  /** Finds what the server took of the writes whose answer got lost. That is the person's own work and not news, so an Undo
   * since then still counts, and new blocks are not made a second time. */
  private recognise(doc: DocumentState): void {
    const saves = new Map(doc.saves?.map((save) => [save.key, save.added]));
    const landed = this.unsure.findLast(({ key }) => saves.has(key));
    if (!landed) {
      this.unsure = this.unsure.flatMap((lost) => this.compare(doc, lost) ?? []);
      return;
    }
    const { key, ops, added, nodes } = landed, names = saves.get(key)!;
    added.forEach((id, index) => this.name(id, names[index]!));
    this.base = afterOps(this.base, ops, added, nodes);
    this.unsure = [];
  }

  /** For a write that the document does not name. Gives back what of it may still come: news can be older than that write. */
  private compare(doc: DocumentState, lost: LostWrite): LostWrite | null {
    const { seq, ops, added, nodes } = lost;
    // Where this document has another version of a block, the page shows that one. The write then no longer says what the page holds.
    const was = new Map(this.base.map((block) => [block.id, block.content])), now = new Map(doc.blocks.map((block) => [block.id, block]));
    const untouched = (id: string) => was.has(id) && now.has(this.toServer(id)) && sameContent(was.get(id)!, now.get(this.toServer(id))!);
    // A deletion that the person took back since stays: the block is on the page again.
    const back = (op: DocumentOp) => op.op === "delete" && blocksOf(this.state.doc).some((node) => node.attrs.id === op.id);
    const left = (some: readonly DocumentOp[]) => some.filter((op) => op.op === "insert" || op.op === "move" || untouched(op.id) || back(op));
    // With so few changes since, the server can't have forgotten the key: the write is not in this document.
    if (doc.saves && doc.seq - seq <= DOCUMENT_LIMITS.keptWriters) return { ...lost, seq: doc.seq, ops: left(ops) };
    const known = new Set(this.base.map((block) => this.toServer(block.id)));
    // A new block taken for someone else's is there twice. The other way round, a line of someone else could go.
    const strangers = doc.saves ? [] : doc.blocks.filter((block) => !known.has(block.id) && block.by.kind === "person");
    const found = new Set<string>();
    for (const id of added) {
      const content = blockContent(nodes.get(id)!);
      const at = strangers.findIndex((block) => sameContent(content, block));
      if (at < 0) continue;
      this.name(id, strangers.splice(at, 1)[0]!.id);
      found.add(id);
    }
    const there = new Map(doc.blocks.map((block) => [this.toLocal(block.id), block]));
    let made = 0;
    // Each change counts for itself: another person can have deleted the same block while this write never arrived.
    let taken = ops.filter((op) => {
      if (op.op === "insert") return found.has(added[made++]!);
      const block = there.get(op.id);
      if (op.op === "delete") return !block;
      return op.op === "move" || (block !== undefined && sameContent(blockContent(nodes.get(op.id)!), block));
    });
    const next = (list: readonly DocumentOp[]) => afterOps(this.base, list, added.filter((id) => found.has(id)), nodes);
    const moved = next(taken), here = new Set(moved.map((block) => block.id));
    const order = (ids: readonly string[]) => ids.filter((id) => there.has(id) && here.has(id)).join();
    if (order(moved.map((block) => block.id)) !== order([...there.keys()])) taken = taken.filter((op) => op.op !== "move");
    this.base = next(taken);
    const rest = left(ops.filter((op) => !taken.includes(op)));
    return rest.length ? { ...lost, seq: doc.seq, ops: rest, added: added.filter((id) => !found.has(id)) } : null;
  }

  private schedule(ms: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      // Text on its way through an input method is not finished, and an answer would disturb it.
      if (this.view?.composing()) this.schedule(ms);
      else void this.save();
    }, ms);
  }

  /** Sends what is not saved yet, one write at a time, until nothing is left. */
  save(): Promise<boolean> { return this.send(); }

  /** Saves all that the person put in, the pictures that are still on their way too. */
  async flush(): Promise<boolean> {
    while (this.uploading) await this.adding;
    return this.save();
  }

  /** `base`: the document's change when the person began to type the title, so a newer title is not written over. */
  rename(title: string, base: number): Promise<boolean> { this.title = { title, base }; return this.send(); }

  private async send(): Promise<boolean> {
    while (this.busy) await this.busy;
    const job = this.exchange();
    this.busy = job;
    this.tell();
    try {
      return await job;
    } finally {
      this.busy = null;
      const news = this.waiting;
      this.waiting = null;
      if (news && news.seq > this.seq) this.take(news);
      this.tell();
    }
  }

  private async exchange(): Promise<boolean> {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    let lost: LostWrite | null = null;
    try {
      if (this.failures) {
        const doc = await this.server.read();
        if (doc.seq > this.seq) { this.take(doc); this.server.saved(doc); }
        // A server that names no saves leaves only the guess that was just made.
        if (!doc.saves) this.unsure = [];
        if (this.title?.title === doc.title) this.title = null;
      }
      while (!this.refused) {
        const doc = this.state.doc, { ops: all, added: allAdded } = this.pending();
        if (!all.length) break;
        const ops = all.slice(0, DOCUMENT_LIMITS.opsPerWrite);
        const added = allAdded.slice(0, ops.filter((op) => op.op === "insert").length);
        const nodes = new Map(blocksOf(doc).map((node) => [node.attrs.id as string, node]));
        const key = documentSaveKey(this.page, ++this.saves);
        lost = { key, seq: this.seq, ops, added, nodes };
        const answer = await this.server.write(this.seq, ops.map(this.forServer), undefined, key);
        lost = null;
        // The document of an answer names no saves, and an older write of this page can be the reason for a refusal.
        const news = answer.refused !== null && this.unsure.length ? await this.server.read() : answer.doc;
        if (answer.refused === null) {
          this.unsure = [];
          added.forEach((id, index) => { if (answer.added[index]) this.name(id, answer.added[index]!); });
          this.base = afterOps(this.base, ops, added, nodes);
        } else if (news.seq <= this.seq) {
          this.refusedDoc = doc;
          this.note = "refused";
        }
        if (news.seq > this.seq) this.take(news);
        this.server.saved(news);
        this.reached();
        if (answer.refused === null && ops.length === all.length) break;
      }
      const wanted = this.title;
      if (wanted) {
        const answer = await this.server.write(Math.min(this.seq, wanted.base), [], wanted.title);
        if (this.title === wanted) this.title = null;
        const refused = answer.refused !== null;
        // A read that fails must not hide that the title was refused.
        const news = this.unsure.length ? await this.server.read().catch((error: unknown) => { if (refused) return null; throw error; }) : answer.doc;
        if (news && news.seq > this.seq) this.take(news);
        if (news) this.server.saved(news);
        this.reached();
        if (refused) { this.note = "conflict"; return false; }
      }
      this.reached();
      if (this.refused) return false;
      if (this.note === "refused") this.note = null;
      return true;
    } catch (error) {
      this.note = "failed";
      if (lost) this.unsure = [...this.unsure, lost].slice(-DOCUMENT_LIMITS.keptWriters);
      const wait = RETRY_MS[Math.min(this.failures, RETRY_MS.length - 1)]!;
      this.failures += 1;
      const status = (error as { status?: unknown }).status;
      const final = typeof status === "number" && status >= 400 && status < 500 && status !== 408 && status !== 429;
      if (final) this.title = null;
      if (!final && !this.closed) this.schedule(wait);
      return false;
    }
  }

  private forServer = (op: DocumentOp): DocumentOp => ({
    ...op, ...("id" in op ? { id: this.toServer(op.id) } : {}), ...("after" in op && op.after ? { after: this.toServer(op.after) } : {}),
  } as DocumentOp);

  private reached(): void {
    this.failures = 0;
    if (this.note === "failed") this.note = null;
  }

  /** The page closes: what is typed still goes out, once. */
  close(): void {
    this.closed = true;
    this.unhear?.();
    this.unhear = null;
    if (this.title || this.pending().ops.length) void this.save();
    else if (this.timer) clearTimeout(this.timer);
  }

  /** The page opens again on the same document. */
  reopen(): void {
    this.closed = false;
    this.unhear ??= this.shelf.listen(this.hearKept);
    this.hearKept();
  }
}
