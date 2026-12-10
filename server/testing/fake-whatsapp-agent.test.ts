import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createWaAgentClient, WaAgentError } from "../whatsapp-agent/client.ts";
import { startFakeWhatsAppAgent, type FakeWhatsAppAgent } from "./fake-whatsapp-agent.ts";

const open: FakeWhatsAppAgent[] = [];
const start = async (options?: Parameters<typeof startFakeWhatsAppAgent>[0]) => {
  const fake = await startFakeWhatsAppAgent(options);
  open.push(fake);
  return fake;
};
afterEach(async () => {
  await Promise.all(open.splice(0).map((fake) => fake.close()));
});

const raw = (fake: FakeWhatsAppAgent, path: string, init: RequestInit = {}, key: string | null = fake.key) =>
  fetch(`${fake.url}${path}`, { ...init, headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...init.headers } });
const clientFor = (fake: FakeWhatsAppAgent) => createWaAgentClient({ baseUrl: fake.url, key: fake.key });
const errorOf = async (run: () => Promise<unknown>) => (await run().then(() => null, (error: unknown) => error)) as WaAgentError;
/** Waits until the fake holds the poll that was just sent. */
const held = async (fake: FakeWhatsAppAgent) => {
  for (let i = 0; i < 400 && fake.polls.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
};

describe("fake WhatsApp Agent API", () => {
  it("answers 401/190 without a key and 400/100 with a wrong key", async () => {
    const fake = await start();
    const none = await raw(fake, "/updates?timeout=0", {}, null);
    expect(none.status).toBe(401);
    expect(((await none.json()) as { error: { code: number } }).error.code).toBe(190);
    const wrong = await raw(fake, "/updates?timeout=0", {}, "other-key");
    expect(wrong.status).toBe(400);
    expect(((await wrong.json()) as { error: { code: number } }).error.code).toBe(100);
  });

  it("returns 204 on timeout 0, and queued entries at or after an offset", async () => {
    const fake = await start();
    expect((await raw(fake, "/updates?timeout=0")).status).toBe(204);
    const first = fake.push({ text: { body: "one" } });
    const second = fake.push({ text: { body: "two" } });
    const all = (await (await raw(fake, "/updates?offset=1&timeout=0")).json()) as { next_offset: number; entry: Array<{ changes: Array<{ value: { messages: Array<{ id: string; from: string }> } }> }> };
    expect(all.entry.map((entry) => entry.changes[0]!.value.messages[0]!.id)).toEqual([first, second]);
    expect(all.entry[0]!.changes[0]!.value.messages[0]!.from).toBe(fake.creator);
    expect(all.next_offset).toBe(3);
    const rest = (await (await raw(fake, "/updates?offset=2&timeout=0")).json()) as { entry: unknown[] };
    expect(rest.entry).toHaveLength(1);
    expect((await raw(fake, "/updates?offset=3&timeout=0")).status).toBe(204);
    expect(fake.polls.map((poll) => poll.offset)).toEqual([null, "1", "2", "3"]);
  });

  it("skips the backlog without an offset and wakes a held poll on push", async () => {
    const fake = await start();
    fake.push({ text: { body: "old" } });
    const waiting = raw(fake, "/updates?timeout=5");
    await held(fake);
    const fresh = fake.push({ text: { body: "new" } });
    const body = (await (await waiting).json()) as { entry: Array<{ changes: Array<{ value: { messages: Array<{ id: string }> } }> }> };
    expect(body.entry).toHaveLength(1);
    expect(body.entry[0]!.changes[0]!.value.messages[0]!.id).toBe(fresh);
  });

  it("ends a held poll with 409/1752041 when a newer poll starts", async () => {
    const fake = await start();
    const first = raw(fake, "/updates?timeout=5");
    await held(fake);
    const second = raw(fake, "/updates?timeout=1");
    const ended = await first;
    expect(ended.status).toBe(409);
    expect(((await ended.json()) as { error: { code: number } }).error.code).toBe(1752041);
    expect((await second).status).toBe(204);
  });

  it("forces answers once each, in order, and stops working after rotateKey", async () => {
    const fake = await start();
    fake.failNext("updates", { status: 500 });
    fake.failNext("updates", { status: 429, message: "(#130429) slow" });
    expect((await raw(fake, "/updates?timeout=0")).status).toBe(500);
    const limited = await raw(fake, "/updates?timeout=0");
    expect(limited.status).toBe(429);
    expect(((await limited.json()) as { error: { code: number } }).error.code).toBe(130429);
    expect((await raw(fake, "/updates?timeout=0")).status).toBe(204);
    const old = fake.key;
    fake.rotateKey("test-key-5678");
    expect((await raw(fake, "/updates?timeout=0", {}, old)).status).toBe(400);
    expect((await raw(fake, "/updates?timeout=0", {}, "test-key-5678")).status).toBe(204);
  });

  it("refuses a send to anyone but the creator with 403/131005", async () => {
    const fake = await start();
    const send = (to: string) => raw(fake, "/messages", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messaging_product: "whatsapp", to, type: "text", text: { body: "hi" } }) });
    const refused = await send("user:2000002");
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { error: { code: number } }).error.code).toBe(131005);
    expect((await send(fake.creator)).status).toBe(200);
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]).toMatchObject({ to: fake.creator, type: "text" });
  });

  it("uploads multipart, reports info, and serves the bytes with a matching hex sha256", async () => {
    const fake = await start();
    const bytes = new Uint8Array([1, 2, 3, 4, 5]);
    const form = new FormData();
    form.set("messaging_product", "whatsapp");
    form.set("type", "image/png");
    form.set("file", new Blob([bytes], { type: "image/png" }), "a.png");
    const upload = await raw(fake, "/media", { method: "POST", body: form });
    expect(upload.status).toBe(200);
    const { id } = (await upload.json()) as { id: string };
    expect(fake.uploads).toEqual([{ id, mime: "image/png", filename: "a.png", bytes: 5 }]);
    const info = (await (await raw(fake, `/media/${id}`)).json()) as { url: string; sha256: string; file_size: number; mime_type: string };
    expect(info).toMatchObject({ file_size: 5, mime_type: "image/png" });
    const download = await raw(fake, new URL(info.url).pathname.slice("/agent/v1".length));
    const got = Buffer.from(await download.arrayBuffer());
    expect([...got]).toEqual([...bytes]);
    expect(info.sha256).toBe(createHash("sha256").update(got).digest("hex"));
    expect((await raw(fake, "/media/unknown")).status).toBe(400);
  });

  it("refuses an upload over the limit of its type with 400/131053", async () => {
    const fake = await start();
    const form = new FormData();
    form.set("type", "image/png");
    form.set("file", new Blob([new Uint8Array(5_000_001)], { type: "image/png" }), "big.png");
    const answer = await raw(fake, "/media", { method: "POST", body: form });
    expect(answer.status).toBe(400);
    expect(((await answer.json()) as { error: { code: number } }).error.code).toBe(131053);
  });
});

describe("the real client against the fake", () => {
  it("polls, sends, marks read, uploads, downloads and deletes", async () => {
    const fake = await start();
    const client = clientFor(fake);
    const waiting = client.pollUpdates({ timeout: 5 });
    await held(fake);
    const media = fake.addMedia(new Uint8Array([9, 8, 7]), "audio/ogg");
    const id = fake.push({ type: "audio", audio: { id: media.id, mime_type: "audio/ogg", sha256: media.sha256, voice: true } });
    const updates = await waiting;
    expect(updates.messages.map((message) => message.id)).toEqual([id]);
    expect(updates.nextOffset).toBe("2");

    const info = await client.mediaInfo(media.id);
    const bytes = await client.downloadMedia(info.url, 100);
    expect([...bytes]).toEqual([9, 8, 7]);
    expect(Buffer.from(media.sha256, "base64").toString("hex")).toBe(info.sha256Hex);

    await client.sendStatus(id, true);
    expect(fake.statuses).toEqual([{ messageId: id, typing: true }]);
    const uploaded = await client.uploadMedia({ bytes: new Uint8Array([1, 2]), mime: "application/pdf", filename: "a.pdf" });
    const sent = await client.sendMessage(fake.creator, { type: "document", document: { id: uploaded.id, filename: "a.pdf" } });
    expect(sent.id).toMatch(/^wamid\./);
    await client.deleteMedia(uploaded.id);
    expect((await errorOf(() => client.mediaInfo(uploaded.id))).kind).toBe("bad_request");
  });

  it("maps the fake's refusals to client error kinds", async () => {
    const fake = await start();
    const client = clientFor(fake);
    expect((await errorOf(() => client.sendMessage("user:2000002", { type: "text", text: { body: "x" } }))).kind).toBe("not_creator");
    const waiting = errorOf(() => client.pollUpdates({ timeout: 5 }));
    await held(fake);
    await client.pollUpdates({ timeout: 0 });
    expect((await waiting).kind).toBe("used_elsewhere");
    fake.rotateKey("test-key-5678");
    expect((await errorOf(() => client.pollUpdates({ timeout: 0 }))).kind).toBe("key_rejected");
    fake.failNext("messages", { status: 500 });
    const fresh = createWaAgentClient({ baseUrl: fake.url, key: "test-key-5678" });
    expect((await errorOf(() => fresh.sendMessage(fake.creator, { type: "text", text: { body: "x" } }))).kind).toBe("uncertain");
  });
});
