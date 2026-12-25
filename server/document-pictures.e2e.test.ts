// A real server and the real injected agents proxy; only the provider's planning is scripted (room-handoff-agent).
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";

import { launchVerificationServer, type VerificationServer } from "../scripts/control-seira.ts";
import { readJsonLines } from "./testing/json-lines.ts";
import { pngFixture } from "./testing/picture-fixture.ts";
import { unzipText } from "./testing/zip-fixture.ts";

let fixture: VerificationServer;
let url: string;
let dataDir: string;
let planPath: string;
let bot: { id: string; threadId: string };
let other: { id: string; threadId: string };

const api = async (method: string, path: string, body?: unknown, status = 200) => {
  const raw = body instanceof Uint8Array;
  const response = await fetch(url + path, {
    method, headers: { "content-type": raw ? "image/png" : "application/json", origin: url },
    ...(body === undefined ? {} : { body: raw ? new Blob([new Uint8Array(body)]) : JSON.stringify(body) }), signal: AbortSignal.timeout(15_000),
  });
  const result = await response.json() as any;
  expect(response.status, `${method} ${path}: ${JSON.stringify(result).slice(0, 400)}`).toBe(status);
  return result;
};
const write = (documentId: string, seq: number, attachment: string, status = 200) => api("POST", `/api/documents/${documentId}/write`, { seq, ops: [{ op: "insert", block: { type: "image", attachment } }] }, status);
const stored = (name: string) => join(dataDir, "attachments", name);
const newDocument = async (threadId: string) => (await api("POST", "/api/documents", { threadId, title: "Report" }, 201)).id as string;

beforeAll(async () => {
  fixture = await launchVerificationServer({}, undefined, undefined, undefined, undefined, { scripted: true });
  ({ url, dataDir } = fixture.info);
  planPath = join(dataDir, "room-plan.json");
  writeFileSync(planPath, "{}");
  bot = (await api("POST", "/api/bots", { name: "Writer" }, 201)).bot;
  other = (await api("POST", "/api/bots", { name: "Other" }, 201)).bot;
}, 90_000);

afterAll(async () => {
  await fixture?.close();
});

it("a person's picture is stored, served safely, kept out of other conversations, downloaded in Word and deleted with the document", async () => {
  const id = await newDocument(bot.threadId);
  const { attachment } = await api("POST", `/api/documents/${id}/pictures`, pngFixture(20, 10), 201);
  await write(id, 0, attachment);
  const served = await fetch(`${url}/api/attachments/${attachment}`);
  expect(served.status).toBe(200);
  expect(Object.fromEntries(served.headers)).toMatchObject({ "content-type": "image/png", "x-content-type-options": "nosniff", "cache-control": "private, no-store" });
  expect(Buffer.from(await served.arrayBuffer())).toEqual(pngFixture(20, 10));
  expect((await write(await newDocument(other.threadId), 0, attachment, 409)).refused).toMatchObject([{ code: "picture_not_found" }]);
  const word = unzipText(Buffer.from(await (await fetch(`${url}/api/documents/${id}/docx`)).arrayBuffer()));
  expect(word["word/_rels/document.xml.rels"]).toContain('Target="media/image1.png"');
  expect(word).toHaveProperty(["word/media/image1.png"]);
  const print = await fetch(`${url}/api/documents/${id}/print`);
  expect(print.headers.get("content-security-policy")).toMatch(/^sandbox; default-src 'none'/);
  expect(await print.text()).toContain(`<img src="data:image/png;base64,${pngFixture(20, 10).toString("base64")}"`);
  await api("DELETE", `/api/documents/${id}`);
  await expect.poll(() => existsSync(stored(attachment)), { timeout: 20_000 }).toBe(false);
}, 60_000);

it("a bot adds a picture from its own folder and one that a message of the chat shows", async () => {
  const id = await newDocument(bot.threadId);
  const own = join(dataDir, "workspaces", bot.id, "chart.png");
  mkdirSync(join(dataDir, "workspaces", bot.id), { recursive: true });
  writeFileSync(own, pngFixture(6, 6));
  const sent = await api("POST", "/api/attachments", pngFixture(7, 7), 201);
  const insert = (path: string) => ({ op: "insert", block: { type: "image", path, text: basename(path) } });
  const step = (ops: unknown[], expectError: boolean) => ({ tool: "document", arguments: { action: "write", document_id: id, seq: 0, ops }, expectError });
  const theirs = (await api("POST", `/api/documents/${await newDocument(other.threadId)}/pictures`, pngFixture(8, 8), 201)).attachment;
  writeFileSync(planPath, JSON.stringify({ [bot.id]: { script: [{ key: "PIC-1", match: ["PIC-1"], steps: [step([insert(stored(theirs))], true), step([insert(own), insert("chat:1")], false)], reply: "Done", timeoutMs: 20_000 }] } }));
  await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `PIC-1: put these in the report.\n\n<attached-image path="${sent.path}" />` }, 202);
  let turn: any;
  await expect.poll(() => (turn = readJsonLines(`${planPath}.evidence.jsonl`).find((one: any) => one.planKey === "PIC-1")) !== undefined, { timeout: 30_000 }).toBe(true);
  const [refused, wrote] = turn.evidence.filter((one: any) => one.step).map((one: any) => (one.response.result?.content ?? []).map((part: any) => part.text).join("\n"));
  expect(refused).toContain("bad_picture");
  expect(wrote).toMatch(/^Wrote to "Report": 2 added/);
  const { blocks } = await api("GET", `/api/documents/${id}`);
  expect(blocks.map((block: any) => block.text)).toEqual(["chart.png", "chat:1"]);
  expect(blocks[1].attachment).toBe(basename(sent.path));
  expect(blocks[0].attachment).toMatch(/^[0-9a-f-]{36}\.png$/);
  expect(existsSync(stored(blocks[0].attachment))).toBe(true);
}, 90_000);
