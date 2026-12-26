export type { DocumentCardData, DocumentFrame, DocumentMessageFields } from "../packages/phone-protocol/src/document.ts";

// A document that bots and people write together in a conversation: a list of blocks, each with a type and inline
// Markdown text. Bots change it with ops through the `document` tool; the person edits it beside the chat.

export const DOCUMENT_ID_PATTERN = /^doc_[0-9a-z]{16}$/;
export const DOCUMENT_BLOCK_ID_PATTERN = /^b[0-9a-z]{1,10}$/;
export const DOCUMENT_SAVE_KEY_PATTERN = /^[\w-]{16,64}$/;

export const DOCUMENT_LIMITS = {
  title: 120,
  /** Blocks in one document. */
  blocks: 2_000,
  /** Characters of one block's text, a code block's included. */
  text: 20_000,
  /** The whole document, as JSON. */
  bytes: 1_000_000,
  opsPerWrite: 200,
  /** Writes remembered per document: who wrote, and the key of a save. */
  keptWriters: 200,
  /** Blocks one read shows in full. */
  readBlocks: 400,
  /** A bot's change can be taken back until the document has changed this many times since. */
  keptChanges: 5_000,
  /** What the bots' changes to one document may keep for that, the oldest dropped first. */
  keptBytes: 8_000_000,
  /** Documents in one conversation. */
  perThread: 100,
  tableRows: 200,
  tableColumns: 20,
  cell: 2_000,
  language: 30,
  /** Characters of a picture's caption. */
  caption: 1_000,
  /** Pictures shown in one document. */
  pictures: 100,
  /** Picture files one document keeps, those its blocks no longer show included. */
  pictureFiles: 200,
  pictureBytes: 10 * 1024 * 1024,
  /** Width times height. A small file can hold a picture that takes gigabytes of memory to show. */
  picturePixels: 100_000_000,
  /** Picture files one write of a bot may bring in. */
  picturesPerWrite: 20,
  /** Ops in one write of a guest. */
  guestOps: 50,
  /** Those ops as JSON, in UTF-8. */
  guestBytes: 64 * 1024,
  /** The part of `blocks` and `bytes` that guests can fill. The rest is the owner's. */
  guestShare: 0.9,
  /** Writes in a minute: of one guest, and of all guests of a document. */
  guestWritesPerMinute: 30,
  documentGuestWritesPerMinute: 120,
  /** Guests' writes to one document that wait for the person to look, as a count and as what an undo of them keeps. At
   * either limit guests can't write. */
  guestKeptWrites: 2_000,
  guestKeptBytes: 8_000_000,
  /** The part of both that one guest can fill, so one alone can't stop the others. */
  guestOwnShare: 0.5,
  /** Documents open for editing by guests on one server. */
  guestDocuments: 5,
  /** Guests editing one document at a time. */
  guestEditors: 10,
  /** The least time between two versions of a document that go to its guests. */
  guestVersionMs: 3_000,
} as const;

export const DOCUMENT_BLOCK_TYPES = ["heading", "paragraph", "bullet", "numbered", "todo", "quote", "code", "divider", "table", "image"] as const;
export type DocumentBlockType = (typeof DOCUMENT_BLOCK_TYPES)[number];

/** Who wrote a block last, or made a document: a bot by id, a person by their key, or a guest: someone invited to edit
 * this one document at its link, by an id that means nothing outside that link. */
export type DocumentAuthor = { kind: "bot"; id: string } | { kind: "person"; id: string } | { kind: "guest"; id: string };

/** What a block holds. `text` is inline Markdown (bold, italic, code, links); a table has `rows` instead, and
 * an image an `attachment`, its `text` a plain caption that is also its alt text. */
export interface DocumentBlockContent {
  type: DocumentBlockType;
  text?: string;
  /** A heading's level, 1 to 3. */
  level?: 1 | 2 | 3;
  /** A list item's depth, 0 to 4. */
  indent?: number;
  /** A todo's state. */
  checked?: boolean;
  /** A code block's language. */
  language?: string;
  /** A table's cells, the first row its header. */
  rows?: string[][];
  /** An image's stored picture: a file name in the attachment store, served at `/api/attachments/<name>`. Never a URL or a path. */
  attachment?: string;
  /** An image's width, 1 to 100 percent of the text's width. Absent: the picture's own size, at most the text's width. */
  width?: number;
}

export interface DocumentBlock extends DocumentBlockContent {
  id: string;
  /** The document change that last changed this block. */
  seq: number;
  by: DocumentAuthor;
}

export interface DocumentSummary {
  id: string;
  threadId: string;
  title: string;
  /** Goes up by one with every change. */
  seq: number;
  blockCount: number;
  createdBy: DocumentAuthor;
  /** Security: a guest has written in this document, so any part of it can hold outside text, whoever its blocks name. It
   * never goes away. */
  guestWrote?: true;
  createdAt: number;
  updatedAt: number;
}

export interface DocumentState extends DocumentSummary {
  blocks: DocumentBlock[];
  /** Only in a person's read: their own newest saves that the server took and that came with a key. */
  saves?: DocumentSave[];
}

/** A save the server took whole. `key` is the page's own random name for it, `added` its new blocks in the order of its ops. */
export interface DocumentSave { key: string; added: string[] }

/** The key of a page's save. A page sends one save at a time, so its keys tell the server which save is the newer one. */
export const documentSaveKey = (page: string, count: number): string => `${page}_${count}`;

/** Whether both keys come from one page and `key` is of a later save than `than`. */
export function laterSave(key: string, than: string): boolean {
  const [page, count] = splitKey(key), [otherPage, otherCount] = splitKey(than);
  return page !== "" && page === otherPage && count > otherCount;
}
function splitKey(key: string): [page: string, count: number] {
  const at = key.lastIndexOf("_"), count = key.slice(at + 1);
  return at > 0 && /^\d{1,15}$/.test(count) ? [key.slice(0, at), Number(count)] : ["", 0];
}

/** What a Word file held that its new document does not, as counts. */
export interface DocumentImportDropped {
  pictures: number;
  textBoxes: number;
  /** Charts, diagrams and embedded files. */
  objects: number;
  equations: number;
  /** References to footnotes and endnotes. */
  notes: number;
  comments: number;
  /** Tracked deletions. */
  deletedText: number;
  hiddenText: number;
  /** Links to anything but a web or mail address. Their text is kept. */
  links: number;
  tablesOfContents: number;
  /** Tables too wide or with too much text in a cell. Their text is kept as blocks. */
  tableGrids: number;
}

/** The answer of an import: the new document, and what was left out. */
export interface DocumentImported extends DocumentState { dropped: DocumentImportDropped }

/** One change. `after` names the block a new or moved block follows; null puts it first, absent puts it last. `seen` is
 * the block's own seq as the writer read it, checked in place of the write's base. */
export type DocumentOp =
  | { op: "insert"; after?: string | null; block: DocumentBlockContent }
  | { op: "update"; id: string; seen?: number; set: Partial<Omit<DocumentBlockContent, "type">> & { type?: DocumentBlockType } }
  | { op: "delete"; id: string; seen?: number }
  | { op: "move"; id: string; seen?: number; after?: string | null };

// A pipe in a cell is written as its character reference, so it can't split the cell and no escape needs escaping.
const TABLE_LINE = (row: readonly string[]) => `| ${row.map((cell) => cell.replace(/\|/g, "&#124;").replace(/\r\n?|\n/g, " ")).join(" | ")} |`;

/** One block as Markdown. `pad` is the room a list item has before its mark. */
export function blockMarkdown(block: DocumentBlockContent, number = 1, pad = "  ".repeat(block.indent ?? 0)): string {
  const text = block.text ?? "";
  // The other lines of an item start under its text, or they are no part of it.
  const item = (mark: string, box = "") => `${pad}${mark} ${box}${text.replace(/\r\n?|\n/g, `$&${pad}${" ".repeat(mark.length + 1)}`)}`;
  switch (block.type) {
    case "heading": return `${"#".repeat(block.level ?? 1)} ${text}`;
    case "bullet": return item("-");
    case "numbered": return item(`${number}.`);
    case "todo": return item("-", `[${block.checked ? "x" : " "}] `);
    case "quote": return text.split("\n").map((line) => `> ${line}`).join("\n");
    case "code": {
      // A fence longer than any run of backticks inside, so the code can't close it early.
      const fence = "`".repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((run) => run[0].length + 1)));
      return `${fence}${block.language ?? ""}\n${text}\n${fence}`;
    }
    case "divider": return "---";
    case "table": {
      const rows = block.rows ?? [];
      if (!rows.length) return "";
      const [head, ...body] = rows;
      return [TABLE_LINE(head!), TABLE_LINE(head!.map(() => "---")), ...body.map(TABLE_LINE)].join("\n");
    }
    // The title says that the file is not beside the Markdown.
    case "image": return `![${(text || "Picture").replace(/[\\[\]]/g, "\\$&")}](${block.attachment ?? ""} "This picture is kept in Seira and is not part of this file")`;
    default: return text;
  }
}

/** The whole document as Markdown, its title as the first heading. */
export function documentMarkdown(doc: Pick<DocumentState, "title" | "blocks">): string {
  const lines: string[] = [`# ${doc.title}`];
  /** The list items that the next item can be under: the number of each, 0 for none, and the room its mark takes. */
  const items: { number: number; width: number }[] = [];
  for (const block of doc.blocks) {
    if (block.type !== "bullet" && block.type !== "numbered" && block.type !== "todo") {
      items.length = 0;
      lines.push(`\n${blockMarkdown(block)}`);
      continue;
    }
    const first = items.length === 0;
    // Markdown reads an item more than one step under the last one, or a nested list that starts at 2, as more of its text.
    const depth = Math.min(block.indent ?? 0, items.length);
    const number = block.type === "numbered" ? (items[depth]?.number ?? 0) + 1 : 0;
    // A blank item can't start a list right under text, and an item ends at a blank second line, so a space counts as text.
    const last = items[depth], starts = !first && (!last || last.number > 0 !== number > 0);
    const shown = (starts ? /^[ \t]*(?:[\r\n]|$)/ : /^[ \t]*[\r\n]/).test(block.text ?? "") ? { ...block, text: `&#32;${block.text ?? ""}` } : block;
    items.length = depth;
    const pad = " ".repeat(items.reduce((room, { width }) => room + width, 0));
    items.push({ number, width: number ? `${number}. `.length : 2 });
    lines.push(`${first ? "\n" : ""}${blockMarkdown(shown, number, pad)}`);
  }
  return `${lines.join("\n")}\n`;
}

const OUTLINE_TEXT = 160;

/** One line per block, for a bot to find what to change: `id type: the start of its text`. A block that a guest wrote last
 * has `(guest)` before the colon, where no text of a block can put it. */
export function documentOutline(blocks: readonly DocumentBlock[], options: { seq?: boolean } = {}): string {
  return blocks.map((block) => {
    const kind = block.type === "heading" ? `h${block.level ?? 1}` : block.type === "todo" ? `todo${block.checked ? "[x]" : "[ ]"}` : block.type;
    const depth = block.indent ? ` indent ${block.indent}` : "";
    const body = block.type === "table" ? `${(block.rows ?? []).length} rows: ${(block.rows?.[0] ?? []).join(" | ")}` : (block.text ?? "");
    const wide = block.width ? ` ${block.width}%` : "";
    const short = body.replace(/\s+/g, " ").trim();
    return `${block.id} ${kind}${depth}${wide}${block.by.kind === "guest" ? " (guest)" : ""}${options.seq ? ` @${block.seq}` : ""}: ${short.length > OUTLINE_TEXT ? `${short.slice(0, OUTLINE_TEXT)}…` : short}`;
  }).join("\n");
}
