import { DOCUMENT_BLOCK_TYPES, DOCUMENT_LIMITS } from "../../shared/document.ts";
import type { ToolCallContext, ToolCallResult } from "./agents-call.ts";
import type { Json } from "./agents-client.ts";

export const DOCUMENT_TOOL_NAMES: ReadonlySet<string> = new Set(["document"]);
const L = DOCUMENT_LIMITS;

export const DOCUMENT_TOOL_DEFINITION = {
  name: "document",
  description:
    "A document of this chat that you and the person write together; they edit it beside the chat. Use it for a report, plan, brief or any long text the person will keep, instead of a long reply. "
    + "list: documents here. create: a new, empty one. read: one line per block (id, type, start of text); ids gives full blocks. write: ops in one batch, all or nothing. "
    + `Batch the whole draft into ONE write, up to ${L.opsPerWrite} ops: {op:"insert",after?,block}, {op:"update",id,set}, {op:"delete",id}, {op:"move",id,after?}. after is a block id, null for the start, absent for the end; inserts after the same block keep their order. `
    + `block: {type: ${DOCUMENT_BLOCK_TYPES.join("|")}, text} with inline Markdown in text (**bold**, _italic_, \`code\`, [link](url)); heading has level 1-3; bullet, numbered and todo have indent 0-4; todo has checked; code has language; table has rows (first row the header) instead of text. `
    + "Send seq from your last create, read or write. A block the person changed after it is refused: read again, then write. Don't paste the document into your reply; say what you wrote.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      action: { type: "string", enum: ["list", "create", "read", "write"] },
      document_id: { type: "string", description: "read, write: from list or create." },
      title: { type: "string", maxLength: L.title, description: "create: its title. write: a new title." },
      seq: { type: "integer", minimum: 0, description: "write: the document's change from your last create, read or write." },
      ids: { type: "array", maxItems: L.readBlocks, items: { type: "string" }, description: "read: full blocks of these ids." },
      cursor: { type: "integer", minimum: 0, description: "read: from the last result, for the next part." },
      ops: { type: "array", maxItems: L.opsPerWrite, items: { type: "object", additionalProperties: true }, description: "write: the changes." },
    },
    required: ["action"],
  },
};

const ACTIONS: ReadonlySet<string> = new Set(["list", "create", "read", "write"]);
type Brief = { id: string; title: string; seq: number; blocks: number };
type Listed = Omit<Brief, "seq">;

function problemText(body: Json): string {
  const refused = Array.isArray(body.refused) ? (body.refused as Array<{ index?: unknown; id?: unknown; code?: unknown; message?: unknown }>) : [];
  const lines = refused.slice(0, 10).map((one) => `- op ${String(one.index)}${one.id ? ` (${String(one.id)})` : ""}: ${String(one.code)}: ${String(one.message)}`);
  const more = refused.length > 10 ? `\n- and ${refused.length - 10} more` : "";
  const code = typeof body.code === "string" ? ` [${body.code}]` : "";
  return `${String(body.error ?? "The document call was refused.")}${code}${lines.length ? `\n${lines.join("\n")}${more}` : ""}${refused.length ? "\nNothing was changed. Fix these and write the whole batch again." : ""}`;
}

function describe(action: string, body: Json): string {
  if (action === "list") {
    const docs = (body.documents as Listed[]) ?? [];
    return docs.length ? `${docs.map((one) => `${one.id} ${JSON.stringify(one.title)}, ${one.blocks} blocks`).join("\n")}\nRead a document to get its seq before you write.` : "No documents in this conversation. Call document action=create.";
  }
  const doc = body.document as Brief;
  if (action === "create") return `Created the document ${doc.id} (seq ${doc.seq}). It is empty and shows as a card in the chat. Call document action=write with document_id ${doc.id} and seq ${doc.seq}.`;
  if (action === "read") {
    if (Array.isArray(body.blocks)) return JSON.stringify({ seq: doc.seq, blocks: body.blocks });
    return `${JSON.stringify(doc.title)} seq ${doc.seq}, ${doc.blocks} blocks:\n${String(body.text) || "(empty)"}${body.cursor !== undefined ? `\nMore: call read again with cursor=${String(body.cursor)}.` : ""}`;
  }
  const count = (key: string) => (Array.isArray(body[key]) ? (body[key] as unknown[]).length : 0);
  const added = Array.isArray(body.added) && body.added.length ? ` New block ids: ${(body.added as string[]).join(", ")}.` : "";
  const missed = body.missed === true ? " Someone else changed it since your last read: read it again before you write more." : "";
  return `Wrote to ${JSON.stringify(doc.title)}: ${count("added")} added, ${count("changed")} changed, ${count("removed")} removed. It has ${doc.blocks} blocks; send seq ${doc.seq} with your next write.${added}${missed}`;
}

export async function callDocumentTool(args: Json, context: ToolCallContext): Promise<ToolCallResult> {
  const action = typeof args.action === "string" ? args.action : "";
  if (!ACTIONS.has(action)) return { text: "document action is list, create, read or write.", isError: true };
  const { document_id: documentId, ...rest } = args;
  const { ok, status, body } = await context.client.apiResponse("/api/internal/document", {
    method: "POST",
    body: JSON.stringify({ fromBotId: context.botId, fromThreadId: context.threadId, ...rest, ...(documentId !== undefined ? { documentId } : {}) }),
  });
  if (!ok) return { text: problemText(body.error === undefined && status ? { ...body, error: `HTTP ${status}` } : body), isError: true };
  return { text: describe(action, body) };
}
