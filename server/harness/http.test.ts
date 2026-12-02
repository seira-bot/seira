import type { IncomingMessage, ServerResponse } from "node:http";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";

import { json, onParsedBody, parsedBodyOf, readBody } from "./http.ts";

function reply(status: number, requestHeaders: Record<string, string> = {}) {
  const sent: { status?: number; body?: string } = {};
  const res = {
    req: { method: "POST", headers: requestHeaders },
    writeHead(code: number) { sent.status = code; return this; },
    end(body: string) { sent.body = body; },
  } as unknown as ServerResponse;
  json(res, status, { error: "auth.example refused the sign-in." });
  return sent;
}

describe("json", () => {
  it.each([502, 504])("answers %i as 500 through Cloudflare, so its page does not replace the error text", (status) => {
    const sent = reply(status, { "cf-ray": "8f1e2d3c4b5a6978-CGK" });
    expect(sent.status).toBe(500);
    expect(JSON.parse(sent.body!)).toEqual({ error: "auth.example refused the sign-in." });
  });

  it.each([502, 504])("keeps %i for a request that did not come through Cloudflare", (status) => {
    expect(reply(status).status).toBe(status);
  });

  it.each([400, 500, 503])("keeps %i through Cloudflare", (status) => {
    expect(reply(status, { "cf-ray": "8f1e2d3c4b5a6978-CGK" }).status).toBe(status);
  });
});

const request = (chunks: Buffer[]) => Readable.from(chunks) as unknown as IncomingMessage;

function splitInsideCharacter(bytes: Buffer, from: number): [Buffer, Buffer] {
  let cut = from;
  while ((bytes[cut]! & 0xc0) !== 0x80) cut += 1;
  return [bytes.subarray(0, cut), bytes.subarray(cut)];
}

describe("readBody", () => {
  it("rejects a throwing body check without letting the exception escape the end callback", async () => {
    const req = new EventEmitter() as IncomingMessage;
    const error = new Error("body check failed");
    onParsedBody(req, () => { throw error; });
    const body = readBody(req);
    const rejected = expect(body).rejects.toBe(error);
    req.emit("data", Buffer.from('{"threadId":"private"}'));
    expect(() => req.emit("end")).not.toThrow();
    await rejected;
    expect(parsedBodyOf(req)).toBeUndefined();
  });

  it("keeps a character whole when a chunk boundary splits it", async () => {
    const text = "مرحبا بالعالم 中文 😀 ".repeat(50);
    const bytes = Buffer.from(JSON.stringify({ text }));
    const body = await readBody(request(splitInsideCharacter(bytes, 100)));
    expect(body.text).toBe(text);
  });

  it("keeps every character whole across many small chunks", async () => {
    const text = "مرحبا 中文 😀".repeat(20);
    const bytes = Buffer.from(JSON.stringify({ text }));
    const chunks: Buffer[] = [];
    for (let at = 0; at < bytes.length; at += 7) chunks.push(bytes.subarray(at, at + 7));
    const body = await readBody(request(chunks));
    expect(body.text).toBe(text);
  });

  it("still refuses a body over the limit", async () => {
    const bytes = Buffer.from(JSON.stringify({ text: "中".repeat(100) }));
    await expect(readBody(request(splitInsideCharacter(bytes, 10)), 64)).rejects.toMatchObject({ status: 413 });
  });
});
