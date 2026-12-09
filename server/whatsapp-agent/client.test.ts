import { describe, expect, it, vi } from "vitest";
import { createWaAgentClient, WaAgentError, type WaAgentErrorKind } from "./client.ts";

const KEY = "test-key-1234";
const BASE = "https://wa.example.test/agent/v1";
const WHO = "user:1000001";

type Answer = { status: number; body?: string; headers?: Record<string, string> };

const errorBody = (code: number, message = "(#" + code + ") Something"): string => JSON.stringify({ error: { message, type: "OAuthException", code, fbtrace_id: "trace" } });

function setup(...answers: Array<Answer | (() => Answer)>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const queue = [...answers];
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const next = queue.length > 1 ? queue.shift()! : queue[0]!;
    const answer = typeof next === "function" ? next() : next;
    return new Response(answer.status === 204 ? null : (answer.body ?? ""), { status: answer.status, ...(answer.headers ? { headers: answer.headers } : {}) });
  }) as unknown as typeof fetch;
  const sleep = vi.fn(async () => undefined);
  const client = createWaAgentClient({ baseUrl: BASE, key: KEY, fetchImpl, sleep });
  return { client, calls, fetchImpl, sleep };
}

const text = { type: "text", text: { body: "hi" } } as const;
const OK_SEND: Answer = { status: 200, body: JSON.stringify({ messaging_product: "whatsapp", contacts: [{ input: WHO, wa_id: WHO }], messages: [{ id: "wamid.AAA" }] }) };
const OK_POLL = (extra = ""): Answer => ({ status: 200, body: `{"object":"whatsapp_agent_platform","entry":[],"next_offset":${extra || "7"}}` });

async function kindOf(run: () => Promise<unknown>): Promise<WaAgentError> {
  const error = await run().then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(WaAgentError);
  return error as WaAgentError;
}

describe("pollUpdates", () => {
  it("sends the key and the query, and parses nested messages", async () => {
    const body = JSON.stringify({
      object: "whatsapp_agent_platform",
      entry: [{ id: "1", changes: [{ field: "messages", value: {
        messaging_product: "whatsapp",
        messages: [
          { from: WHO, id: "wamid.1", timestamp: "1736844652", type: "text", text: { body: "Hello" } },
          { from: WHO, id: "wamid.2", type: "audio", audio: { id: "m1", mime_type: "audio/ogg", sha256: "abc=", voice: true } },
          { from: WHO, id: "wamid.3", type: "reaction", reaction: { message_id: "wamid.1", emoji: "x" } },
          { broken: true },
        ],
        statuses: [{ id: "wamid.0", status: "delivered", recipient_id: WHO }],
      } }] }],
      next_offset: 1287,
    });
    const { client, calls } = setup({ status: 200, body });
    const result = await client.pollUpdates({ offset: "12", timeout: 20, limit: 50 });
    expect(calls[0]!.url).toBe(`${BASE}/updates?offset=12&limit=50&timeout=20`);
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe(`Bearer ${KEY}`);
    expect(result.nextOffset).toBe("1287");
    expect(result.messages.map((message) => message.type)).toEqual(["text", "audio", "reaction"]);
    expect(result.messages[0]!.text).toEqual({ body: "Hello" });
    expect(result.messages[1]!.audio).toEqual({ id: "m1", mime_type: "audio/ogg", sha256: "abc=", voice: true });
    expect(result.statuses).toEqual([{ id: "wamid.0", status: "delivered", recipient_id: WHO }]);
  });

  it("omits offset when none is given", async () => {
    const { client, calls } = setup(OK_POLL());
    await client.pollUpdates({ timeout: 0 });
    expect(calls[0]!.url).toBe(`${BASE}/updates?timeout=0`);
  });

  it("sends offset 0 only when it must start from the beginning", async () => {
    const { client, calls } = setup(OK_POLL());
    await client.pollUpdates({ fromStart: true, timeout: 0 });
    await client.pollUpdates({ offset: "5", fromStart: true, timeout: 0 });
    expect(calls[0]!.url).toBe(`${BASE}/updates?offset=0&timeout=0`);
    expect(calls[1]!.url).toBe(`${BASE}/updates?offset=5&timeout=0`);
  });

  it("returns a null offset on 204", async () => {
    const { client } = setup({ status: 204 });
    expect(await client.pollUpdates({ offset: "5", timeout: 25 })).toEqual({ messages: [], statuses: [], nextOffset: null });
  });

  it("keeps an int64 next_offset exact", async () => {
    const { client } = setup(OK_POLL("9223372036854775807"));
    expect((await client.pollUpdates({ timeout: 0 })).nextOffset).toBe("9223372036854775807");
  });

  it.each(["0", "-1", "abc", "", "1.5", "01", " 1"])("rejects offset %j before any request", async (offset) => {
    const { client, fetchImpl } = setup(OK_POLL());
    await expect(client.pollUpdates({ offset, timeout: 0 })).rejects.toBeInstanceOf(TypeError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("re-throws the abort of the caller as is", async () => {
    const controller = new AbortController();
    const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
      controller.abort(new Error("stop"));
      throw init!.signal!.reason;
    }) as unknown as typeof fetch;
    const client = createWaAgentClient({ baseUrl: BASE, key: KEY, fetchImpl });
    await expect(client.pollUpdates({ timeout: 0, signal: controller.signal })).rejects.toThrow("stop");
  });
});

describe("error mapping", () => {
  const rows: Array<[string, "poll" | "send" | "status" | "upload" | "info" | "delete" | "download", Answer, WaAgentErrorKind]> = [
    ["401 on poll", "poll", { status: 401, body: errorBody(190) }, "key_rejected"],
    ["400/100 on poll", "poll", { status: 400, body: errorBody(100) }, "key_rejected"],
    ["400/100 on statuses", "status", { status: 400, body: errorBody(100) }, "key_rejected"],
    ["400/100 on upload", "upload", { status: 400, body: errorBody(100) }, "key_rejected"],
    ["400/100 on send with (# prefix", "send", { status: 400, body: errorBody(100) }, "key_rejected"],
    ["400/100 on send, field name only", "send", { status: 400, body: errorBody(100, "text.body") }, "bad_request"],
    ["400/100 on media info", "info", { status: 400, body: errorBody(100) }, "bad_request"],
    ["400/100 on media delete", "delete", { status: 400, body: errorBody(100) }, "bad_request"],
    ["404 on download", "download", { status: 404, body: errorBody(100) }, "bad_request"],
    ["409/1752041", "poll", { status: 409, body: errorBody(1752041) }, "used_elsewhere"],
    ["403/131005", "send", { status: 403, body: errorBody(131005) }, "not_creator"],
    ["503 on send", "send", { status: 503, body: errorBody(131016) }, "unreachable"],
    ["500 on send", "send", { status: 500, body: errorBody(2) }, "uncertain"],
    ["500 on poll", "poll", { status: 500, body: errorBody(2) }, "unreachable"],
    ["502 on status", "status", { status: 502, body: "bad gateway" }, "unreachable"],
    ["400/131053", "upload", { status: 400, body: errorBody(131053) }, "too_big"],
    ["400/131009", "send", { status: 400, body: errorBody(131009) }, "bad_request"],
    ["other 4xx", "poll", { status: 418, body: "" }, "bad_request"],
  ];

  it.each(rows)("%s", async (_name, call, answer, kind) => {
    const { client, fetchImpl } = setup(answer);
    const run = {
      poll: () => client.pollUpdates({ timeout: 0 }),
      send: () => client.sendMessage(WHO, text),
      status: () => client.sendStatus("wamid.1", true),
      upload: () => client.uploadMedia({ bytes: new Uint8Array([1]), mime: "image/png", filename: "a.png" }),
      info: () => client.mediaInfo("m1"),
      delete: () => client.deleteMedia("m1"),
      download: () => client.downloadMedia(`${BASE}/media-bytes/m1`, 100),
    }[call];
    const error = await kindOf(run);
    expect(error.kind).toBe(kind);
    expect(error.status).toBe(answer.status);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("maps a network failure on send to uncertain and on poll to unreachable", async () => {
    const fetchImpl = vi.fn(async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch;
    const client = createWaAgentClient({ baseUrl: BASE, key: KEY, fetchImpl });
    expect((await kindOf(() => client.sendMessage(WHO, text))).kind).toBe("uncertain");
    expect((await kindOf(() => client.pollUpdates({ timeout: 0 }))).kind).toBe("unreachable");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("never repeats a send after 500", async () => {
    const { client, fetchImpl, sleep } = setup({ status: 500, body: errorBody(2) });
    expect((await kindOf(() => client.sendMessage(WHO, text))).kind).toBe("uncertain");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("keeps the key, ids and upstream text out of every error", async () => {
    const upstream = `(#131005) key ${KEY} to ${WHO} wamid.SECRET`;
    for (const status of [400, 401, 403, 409, 500, 503]) {
      const { client } = setup({ status, body: errorBody(status === 403 ? 131005 : 100, upstream) });
      const error = await kindOf(() => client.sendMessage(WHO, text));
      for (const secret of [KEY, WHO, "wamid", "SECRET"]) {
        expect(error.message).not.toContain(secret);
        expect(String(error.stack)).not.toContain(KEY);
      }
      expect(error.message).toMatch(/^WhatsApp answered \d{3}( \(code \d+\))?$/);
    }
  });
});

describe("rate limit", () => {
  it("waits 60 s once on 429 and then succeeds", async () => {
    const { client, sleep, fetchImpl } = setup({ status: 429, body: errorBody(130429) }, OK_SEND);
    expect(await client.sendMessage(WHO, text)).toEqual({ id: "wamid.AAA" });
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(60_000, undefined);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("gives up with rate_limited after 3 waits", async () => {
    const { client, sleep, fetchImpl } = setup({ status: 429, body: errorBody(130429) });
    const error = await kindOf(() => client.pollUpdates({ timeout: 0 }));
    expect(error.kind).toBe("rate_limited");
    expect(sleep).toHaveBeenCalledTimes(3);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });
});

describe("requests", () => {
  it("sends a message with the product and the type object", async () => {
    const { client, calls } = setup(OK_SEND);
    await client.sendMessage(WHO, { type: "document", document: { id: "m9", filename: "a.pdf" } });
    expect(calls[0]!.url).toBe(`${BASE}/messages`);
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ messaging_product: "whatsapp", to: WHO, type: "document", document: { id: "m9", filename: "a.pdf" } });
  });

  it("treats a send answer without an id as uncertain", async () => {
    const { client } = setup({ status: 200, body: "{}" });
    expect((await kindOf(() => client.sendMessage(WHO, text))).kind).toBe("uncertain");
  });

  it("sends read and typing in one status call", async () => {
    const { client, calls } = setup({ status: 200, body: '{"success":true}' });
    await client.sendStatus("wamid.1", true);
    await client.sendStatus("wamid.1", false);
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ messaging_product: "whatsapp", status: "read", message_id: "wamid.1", typing_indicator: { type: "text" } });
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({ messaging_product: "whatsapp", status: "read", message_id: "wamid.1" });
  });

  it("uploads multipart and returns the media id", async () => {
    const { client, calls } = setup({ status: 200, body: '{"id":"m42"}' });
    expect(await client.uploadMedia({ bytes: new Uint8Array([1, 2, 3]), mime: "image/png", filename: "a.png" })).toEqual({ id: "m42" });
    const form = calls[0]!.init.body as FormData;
    expect(form.get("messaging_product")).toBe("whatsapp");
    expect(form.get("type")).toBe("image/png");
    expect((form.get("file") as File).name).toBe("a.png");
  });

  it("reads media info and deletes media", async () => {
    const { client, calls } = setup(
      { status: 200, body: JSON.stringify({ url: `${BASE}/media-bytes/m1`, mime_type: "image/png", sha256: "ab12", file_size: 3, id: "m1" }) },
      { status: 200, body: '{"success":true}' },
    );
    expect(await client.mediaInfo("m1")).toEqual({ url: `${BASE}/media-bytes/m1`, mimeType: "image/png", sha256Hex: "ab12", fileSize: 3 });
    await client.deleteMedia("m1");
    expect(calls[1]!.init.method).toBe("DELETE");
    expect(calls[1]!.url).toBe(`${BASE}/media/m1`);
  });
});

describe("downloadMedia", () => {
  it("sends the key to the documented media host and returns the bytes", async () => {
    const { client, calls } = setup({ status: 200, body: "abc" });
    expect((await client.downloadMedia("https://lookaside.fbsbx.com/agent/v1/media/m1/content", 10)).toString()).toBe("abc");
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe(`Bearer ${KEY}`);
  });

  it("sends the key to the origin of a loopback base url", async () => {
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request) => { calls.push(String(url)); return new Response("x"); }) as unknown as typeof fetch;
    const client = createWaAgentClient({ baseUrl: "http://127.0.0.1:4010/agent/v1", key: KEY, fetchImpl });
    await client.downloadMedia("http://127.0.0.1:4010/agent/v1/media-bytes/m1", 10);
    expect(calls).toEqual(["http://127.0.0.1:4010/agent/v1/media-bytes/m1"]);
  });

  it.each([
    "https://cdn.example.test/m1",
    "https://lookaside.fbsbx.com.cdn.example.test/m1",
    "https://cdn.lookaside.fbsbx.com/m1",
    "https://fbsbx.com/m1",
    "http://lookaside.fbsbx.com/m1",
    "https://lookaside.fbsbx.com:8443/m1",
    "https://user:pw@lookaside.fbsbx.com/m1",
    "https://wa.example.test:8443/agent/v1/media-bytes/m1",
    "http://cdn.example.test/m1",
    "ftp://cdn.example.test/m1",
    "not a url",
    "http://127.0.0.1:4010/m1",
  ])(
    "refuses %s before any request, so the key never leaves",
    async (url) => {
      const { client, fetchImpl } = setup({ status: 200, body: "x" });
      expect((await kindOf(() => client.downloadMedia(url, 10))).kind).toBe("bad_request");
      expect(fetchImpl).not.toHaveBeenCalled();
    },
  );

  it("sends the key to the API origin itself", async () => {
    const { client, calls } = setup({ status: 200, body: "abc" });
    await client.downloadMedia(`${BASE}/media-bytes/m1`, 10);
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe(`Bearer ${KEY}`);
  });

  it("does not follow a redirect away from the media host", async () => {
    const { client, calls } = setup({ status: 302, headers: { location: "https://cdn.example.test/m1" } });
    await kindOf(() => client.downloadMedia("https://lookaside.fbsbx.com/agent/v1/media/m1/content", 10));
    expect(calls.map((call) => call.url)).toEqual(["https://lookaside.fbsbx.com/agent/v1/media/m1/content"]);
    expect(calls[0]!.init.redirect).toBe("manual");
  });

  it("throws too_big above the cap, by header and by stream", async () => {
    const withHeader = setup({ status: 200, body: "x", headers: { "content-length": "999" } });
    expect((await kindOf(() => withHeader.client.downloadMedia("https://lookaside.fbsbx.com/m", 10))).kind).toBe("too_big");
    const streamed = setup({ status: 200, body: "0123456789ab" });
    expect((await kindOf(() => streamed.client.downloadMedia("https://lookaside.fbsbx.com/m", 10))).kind).toBe("too_big");
  });
});
