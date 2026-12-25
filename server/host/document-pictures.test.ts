import type { IncomingMessage, ServerResponse } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Readable } from "node:stream";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { InternalTriggerContext } from "../app-trigger-host.ts";
import type { VisibleSet } from "../bot-visibility.ts";
import { callDocumentTool } from "../drivers/agents-document-tool.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { Message } from "../store.ts";
import { PASS, type RouteContext } from "../routes/table.ts";
import { gifFixture, jpegFixture, pngFixture, webpFixture } from "../testing/picture-fixture.ts";

const chats: Record<string, Partial<Message>[]> = {};
vi.mock("../message-db.ts", () => ({
  threadsReferencing: (name: string) => Object.keys(chats).filter((threadId) => JSON.stringify(chats[threadId]).includes(name)),
}));

const ROOT = mkdtempSync(join(tmpdir(), "doc-pictures-"));
process.env.SEIRA_DATA_DIR = join(ROOT, "data");
const { ATTACHMENTS_DIR, saveImage } = await import("../attachments.ts");
const { chatPictures, pictureInfo } = await import("../documents/pictures.ts");
const { extractTurnImages } = await import("../turn-images.ts");
const { createDocuments, documentThreadsOf, dropDocumentsOf } = await import("./document-wiring.ts");

interface Reply { status: number; body?: any }
const auth = { kind: "loopback", scopes: ["admin", "client"] } as RequestAuth;
let wired: ReturnType<typeof createDocuments>;
let level: string;
let hidden: string[];
let copies: string[];
let reads: number;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  mkdirSync(ATTACHMENTS_DIR, { recursive: true });
  level = "chat";
  hidden = [];
  copies = [];
  reads = 0;
  wired = createDocuments({
    dataDir: ":memory:",
    store: { botByThread: (threadId: string) => ({ id: `bot-${threadId}` }), groupByThread: () => undefined, appendMessage: () => ({}), patchMessage: () => null, messagesFor: (threadId: string) => { reads++; return chats[threadId] ?? []; } } as never,
    emit: () => {}, markOutside: () => true, person: () => "p_ada", kept: () => new Set(wired.store.pictures()),
    visible: () => ({ thread: (id: string) => !hidden.includes(id), level: () => level }) as unknown as VisibleSet,
  });
});
afterEach(() => {
  wired.close();
  for (const threadId of Object.keys(chats)) delete chats[threadId];
  vi.useRealTimers();
  rmSync(ATTACHMENTS_DIR, { recursive: true, force: true });
});
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

/** Messages of a chat that show a stored picture: one a person sent, one a bot attached. */
const sent = (name: string): Partial<Message> => ({ role: "user", kind: "text", text: `Look\n\n<attached-image path="${join(ATTACHMENTS_DIR, name)}" />` });
const attached = (name: string): Partial<Message> => ({ role: "bot", kind: "text", text: "", attachments: [{ kind: "image", path: join(ATTACHMENTS_DIR, name), mime: "image/png" }] });
const files = () => readdirSync(ATTACHMENTS_DIR).sort();
const store = (bytes: Buffer, mime = "image/png") => basename(saveImage(bytes, mime).path);
const json = (reply: Reply) => ((_res: ServerResponse, status: number, body: unknown) => { reply.status = status; reply.body = body; }) as RouteContext["json"];

async function upload(documentId: string, bytes: Buffer, headers: Record<string, string> = {}, query = ""): Promise<Reply> {
  const reply: Reply = { status: 0 };
  const path = `/api/documents/${documentId}/pictures`;
  const out = await wired.routes({ req: Object.assign(Readable.from([bytes]), { headers }) as unknown as IncomingMessage, res: {} as ServerResponse, url: new URL(`http://x${path}${query}`), path, method: "POST", auth,
    readBody: (async () => ({})) as RouteContext["readBody"], json: json(reply) });
  return out === PASS ? { status: -1 } : reply;
}

async function write(documentId: string, ops: unknown[]): Promise<Reply> {
  const reply: Reply = { status: 0 };
  const path = `/api/documents/${documentId}/write`;
  await wired.routes({ req: { headers: {} } as IncomingMessage, res: {} as ServerResponse, url: new URL(`http://x${path}`), path, method: "POST", auth,
    readBody: (async () => ({ seq: wired.store.get(documentId)!.seq, ops })) as RouteContext["readBody"], json: json(reply) });
  return reply;
}

const writeAsPerson = write;
const make = (threadId: string) => wired.store.create({ threadId, title: "Report", creator: { kind: "person", id: "p_ada" } })!.id;
const image = (attachment: string) => ({ op: "insert", block: { type: "image", attachment } });

/** A bot whose own files are `own`, by path. */
function bot(own: Record<string, Buffer>, context: Partial<InternalTriggerContext> = {}) {
  const current = { from: { id: "scout", name: "Scout", color: "blue" }, threadId: "t-1", ownsThread: () => true, guestDriven: false, outsideDriven: () => false, canCommit: () => true, ...context } as unknown as InternalTriggerContext;
  const copy = async (path: string) => {
    copies.push(path);
    const bytes = own[path];
    if (!bytes) throw Object.assign(new Error("ENOENT /srv/secret"), { status: 404 });
    return saveImage(bytes, path.endsWith(".png") ? "image/png" : "image/jpeg").path;
  };
  return (args: Record<string, unknown>) => callDocumentTool(args as never, { botId: "scout", threadId: "t-1", client: {
    apiResponse: async (_path: string, init: RequestInit) => {
      const { fromBotId: _bot, fromThreadId: _thread, ...rest } = JSON.parse(String(init.body)) as Record<string, unknown>;
      const reply: Reply = { status: 0 };
      await wired.agentRoutes(current, copy)({ req: {} as IncomingMessage, res: {} as ServerResponse, url: new URL("http://x/api/internal/document"), path: "/api/internal/document", method: "POST", auth,
        readBody: (async () => rest) as RouteContext["readBody"], json: json(reply) });
      return { ok: reply.status < 300, status: reply.status, body: reply.body };
    },
  } } as never);
}

describe("pictureInfo", () => {
  it("reads type and size from the bytes, and nothing from other files", () => {
    expect(pictureInfo(pngFixture(30, 20))).toEqual({ mime: "image/png", width: 30, height: 20 });
    expect(pictureInfo(jpegFixture(640, 480))).toEqual({ mime: "image/jpeg", width: 640, height: 480 });
    expect(pictureInfo(gifFixture(12, 7))).toEqual({ mime: "image/gif", width: 12, height: 7 });
    expect(pictureInfo(webpFixture(1_920, 1_080))).toEqual({ mime: "image/webp", width: 1_920, height: 1_080 });
    for (const bytes of [Buffer.alloc(0), Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"), Buffer.from("<html>"), pngFixture(30, 20).subarray(0, 20), jpegFixture(9, 9).subarray(0, 12), gifFixture(0, 4), Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(5_000, 0xff)])]) {
      expect(pictureInfo(bytes)).toBeNull();
    }
  });
});

describe("chatPictures", () => {
  it("loads the chat once, and parses only the messages that hold the name, each once", () => {
    const names = Array.from({ length: 5 }, () => store(pngFixture(4, 4)));
    const messages = [...names.slice(0, 4).map(sent), attached(names[4]!), { role: "user", kind: "text", text: "Thanks" }] as Message[];
    const load = vi.fn(() => messages), extract = vi.fn(extractTurnImages);
    const pictures = chatPictures(load, extract);
    expect(load).not.toHaveBeenCalled();
    for (let i = 0; i < 3; i++) {
      expect(pictures.has(names[1]!)).toBe(true);
      expect(pictures.has(names[4]!)).toBe(true);
      expect(pictures.has("00000000-0000-4000-8000-000000000000.png")).toBe(false);
    }
    expect(extract).toHaveBeenCalledTimes(1);
    expect([pictures.at(1), pictures.at(2)]).toEqual([names[4], names[3]]);
    expect(extract).toHaveBeenCalledTimes(2);
    expect([pictures.count(), pictures.at(5), pictures.at(6)]).toEqual([5, names[0], undefined]);
    expect(extract).toHaveBeenCalledTimes(4);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("does not count a name that a person only wrote", () => {
    const name = store(pngFixture(4, 4)), pictures = chatPictures(() => [{ role: "user", text: `Where is ${name}?` }]);
    expect([pictures.has(name), pictures.count()]).toEqual([false, 0]);
  });
});

describe("a person's picture", () => {
  it("is stored under the type its bytes have, and goes in the document", async () => {
    const id = make("t-1");
    const saved = await upload(id, jpegFixture(8, 8), { "content-type": "image/svg+xml" }, "?uploadId=3f2b7c1a-1111-4222-8333-444455556666");
    expect(saved).toEqual({ status: 201, body: { attachment: "3f2b7c1a-1111-4222-8333-444455556666.jpg" } });
    expect(await write(id, [image(saved.body.attachment)])).toMatchObject({ status: 200, body: { blocks: [{ type: "image", attachment: saved.body.attachment }] } });
    expect(documentThreadsOf(saved.body.attachment)).toEqual(["t-1"]);
  });

  it("is refused when it is no picture, too large, or has too many pixels, and leaves no file", async () => {
    const id = make("t-1");
    expect(await upload(id, Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"), { "content-type": "image/png" })).toMatchObject({ status: 400, body: { code: "document_picture_type" } });
    expect(await upload(id, pngFixture(1, 1, [40_000, 40_000]))).toMatchObject({ status: 400, body: { error: expect.stringContaining("100 megapixels") } });
    expect(await upload(id, Buffer.alloc(10 * 1024 * 1024 + 1))).toMatchObject({ status: 413, body: { code: "document_picture_too_big" } });
    expect(await upload(id, pngFixture(1, 1), { "content-length": "99999999" })).toMatchObject({ status: 413 });
    expect(files()).toEqual([]);
  });

  it("needs a person who may write in the conversation", async () => {
    const id = make("t-1");
    level = "view";
    expect((await upload(id, pngFixture(1, 1))).status).toBe(403);
    hidden = ["t-1"];
    expect((await upload(id, pngFixture(1, 1))).status).toBe(404);
    expect(files()).toEqual([]);
  });

  it("of another conversation is refused exactly like one that does not exist, until this conversation has it", async () => {
    const mine = make("t-1"), theirs = make("t-2");
    const name = (await upload(theirs, pngFixture(3, 3))).body.attachment as string;
    const refused = await write(mine, [image(name)]);
    expect(refused).toMatchObject({ status: 409, body: { refused: [{ code: "picture_not_found" }] } });
    expect((await write(mine, [image("00000000-0000-4000-8000-000000000000.png")])).body.refused).toEqual(refused.body.refused);
    expect((await write(make("t-2"), [image(name)])).status).toBe(200);
    chats["t-1"] = [{ role: "bot", kind: "text", text: sent(name).text }];
    expect((await write(mine, [image(name)])).status).toBe(409);
    chats["t-1"] = [attached(name)];
    expect((await write(mine, [image(name)])).status).toBe(200);
  });
});

describe("a bot's picture", () => {
  const write = (tool: ReturnType<typeof bot>, documentId: string, ops: unknown[]) => tool({ action: "write", document_id: documentId, seq: wired.store.get(documentId)!.seq, ops });

  it("is copied from its own file, once a batch, under the type the bytes have", async () => {
    const id = make("t-1"), tool = bot({ "/work/chart.png": jpegFixture(9, 9) });
    const wrote = await write(tool, id, [{ op: "insert", block: { type: "image", path: "/work/chart.png", text: "Sales", width: 50 } }, { op: "insert", block: { type: "image", path: "/work/chart.png" } }]);
    expect(wrote.isError, wrote.text).toBeUndefined();
    expect(copies).toEqual(["/work/chart.png"]);
    const blocks = wired.store.get(id)!.blocks;
    expect(blocks[0]).toMatchObject({ type: "image", text: "Sales", width: 50 });
    expect(blocks[0]).not.toHaveProperty("path");
    expect(files()).toEqual([blocks[0]!.attachment]);
    expect(blocks[1]!.attachment).toBe(blocks[0]!.attachment);
    expect(blocks[0]!.attachment).toMatch(/\.jpg$/);
    expect((await tool({ action: "read", document_id: id })).text).toContain("b1 image 50%: Sales");
  });

  it("from the chat is used where it is stored, whatever path the bot was given", async () => {
    const id = make("t-1"), name = store(pngFixture(4, 4));
    chats["t-1"] = [sent(name)];
    const wrote = await write(bot({}), id, [{ op: "insert", block: { type: "image", path: join(ATTACHMENTS_DIR, name) } }]);
    expect(wrote.isError, wrote.text).toBeUndefined();
    expect(copies).toEqual([]);
    expect(wired.store.get(id)!.blocks[0]!.attachment).toBe(name);
  });

  it("from the chat is named by its place, the newest first", async () => {
    const id = make("t-1"), first = store(pngFixture(4, 4)), second = store(gifFixture(5, 5), "image/gif");
    const insert = (path: string) => ({ op: "insert", block: { type: "image", path } });
    expect((await write(bot({}), id, [insert("chat:1")])).text).toContain("This chat has no pictures yet.");
    chats["t-1"] = [sent(first), attached(second), { role: "user", kind: "text", text: "Thanks" }];
    expect((await write(bot({}), id, [insert("chat:1"), insert("chat:2")])).isError).toBeUndefined();
    expect(wired.store.get(id)!.blocks.map((block) => block.attachment)).toEqual([second, first]);
    expect((await write(bot({}), id, [insert("chat:3")])).text).toContain("picture_not_found: This chat has 2 pictures: chat:1 to chat:2.");
    expect((await write(bot({}), id, [insert("chat:0")])).isError).toBe(true);
    expect(copies).toEqual([]);
  });

  it("costs one read of the chat a write, however many the write brings, also in a person's write", async () => {
    const names = Array.from({ length: 12 }, () => store(pngFixture(4, 4)));
    chats["t-1"] = names.map(sent);
    const readsOf = async (run: () => Promise<{ isError?: boolean }>) => {
      reads = 0;
      expect((await run()).isError).toBeFalsy();
      return reads;
    };
    const byBot = (paths: string[]) => readsOf(() => write(bot({}), make("t-1"), paths.map((path) => ({ op: "insert", block: { type: "image", path } }))));
    const one = await byBot([join(ATTACHMENTS_DIR, names[0]!)]);
    expect(await byBot([...names.map((name) => join(ATTACHMENTS_DIR, name)), "chat:1", "chat:2"])).toBe(one);
    chats["t-2"] = chats["t-1"];
    const id = make("t-2");
    expect(await readsOf(async () => ({ isError: (await writeAsPerson(id, names.map(image))).status !== 200 }))).toBe(1);
  });

  it("of another conversation is not used, and a file that is missing or no picture is refused with nothing kept", async () => {
    const id = make("t-1"), name = store(pngFixture(4, 4));
    chats["t-2"] = [sent(name)];
    const tool = bot({ "/work/page.png": Buffer.from("<html>"), "/work/ok.png": pngFixture(2, 2) });
    const other = await write(tool, id, [{ op: "insert", block: { type: "image", path: join(ATTACHMENTS_DIR, name) } }]);
    expect(other).toMatchObject({ isError: true, text: expect.stringContaining("No file was found") });
    expect(other.text).not.toContain("secret");
    expect(await write(tool, id, [{ op: "insert", block: { type: "image", attachment: name } }])).toMatchObject({ isError: true, text: expect.stringContaining("picture_not_found") });
    const mixed = await write(tool, id, [{ op: "insert", block: { type: "image", path: "/work/ok.png" } }, { op: "insert", block: { type: "image", path: "/work/page.png" } }, { op: "insert", block: { type: "image", path: "/work/report.pdf" } }]);
    expect(mixed.text).toContain("- op 1: bad_picture: Use a PNG, JPEG, GIF or WebP picture.");
    expect(mixed.text).toContain("- op 2: bad_picture");
    await write(tool, id, [{ op: "insert", block: { type: "image", path: "/work/ok.png" } }, { op: "delete", id: "b9" }]);
    expect(wired.store.get(id)!.blocks).toEqual([]);
    vi.advanceTimersByTime(0);
    expect(files()).toEqual([name]);
    expect(wired.store.pendingReleases()).toEqual([]);
  });

  it("is not kept when the turn ends while the file is copied", async () => {
    const id = make("t-1");
    const tool = bot({ "/work/ok.png": pngFixture(2, 2) }, { canCommit: () => copies.length === 0 });
    expect(await write(tool, id, [{ op: "insert", block: { type: "image", path: "/work/ok.png" } }])).toMatchObject({ isError: true, text: expect.stringContaining("turn ended") });
    vi.advanceTimersByTime(0);
    expect(files()).toEqual([]);
  });
});

describe("the files of a removed document", () => {
  it("go with its conversation, except one a message still shows", async () => {
    const id = make("t-1");
    const own = (await upload(id, pngFixture(3, 3))).body.attachment as string, shown = (await upload(id, pngFixture(4, 4))).body.attachment as string;
    chats["t-3"] = [attached(shown)];
    dropDocumentsOf("t-1");
    expect(documentThreadsOf(own)).toEqual(["t-1"]);
    vi.advanceTimersByTime(0);
    expect(existsSync(join(ATTACHMENTS_DIR, own))).toBe(false);
    expect(files()).toEqual([shown]);
    expect(documentThreadsOf(own)).toEqual([]);
  });
});
