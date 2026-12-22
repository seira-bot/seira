import { afterEach, describe, expect, it, vi } from "vitest";

import { IMAGE_MODEL_CHOICES } from "../shared/image-generation.ts";
import { IMAGE_MAX_BYTES } from "./attachments.ts";
import { avatarImageStatus } from "./avatar-image.ts";
import { publicFetch } from "./host/linked-servers-egress.ts";
import { generateElevenLabsImage, testElevenLabsImageKey, type ElevenLabsImageDeps } from "./image-elevenlabs.ts";
import { generateImage, imageGenerationReady, imageSlotConfigured, shouldUseFallback, type ImageCredentials } from "./image-generation.ts";
import { imageGenPatchSchema, keepKeysOutOfImageModels } from "./image-generation-config.ts";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const KEY = "elevenlabs-secret";
const SIGNATURE = "signed-secret";
const SIGNED_URL = `https://storage.googleapis.com/generations/private-path?X-Goog-Signature=${SIGNATURE}`;
const API = "https://api.elevenlabs.io/v1/flows/image";

type Reply = Response | Error | (() => Response | Promise<Response>);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const completed = (url = SIGNED_URL) => json({ id: "gen_1", status: "completed", content_url: url, content_mime_type: "image/png" });
const image = (body: ConstructorParameters<typeof Response>[0] = new Uint8Array(PNG), headers: Record<string, string> = { "content-type": "image/png" }) => new Response(body, { status: 200, headers });

function replies(...queue: Reply[]) {
  return vi.fn<typeof fetch>(async () => {
    const next = queue.shift();
    if (!next) throw new Error("unexpected request");
    if (next instanceof Error) throw next;
    return typeof next === "function" ? await next() : next;
  });
}
const accepted = (...after: Reply[]) => replies(json({ id: "gen_1", status: "pending" }), ...after);

const request = { key: KEY, model: "gpt-image-2.5-sunburst", prompt: "owl", aspect: "16:9" as const };
const make = (deps: Partial<ElevenLabsImageDeps>) => generateElevenLabsImage(request, { timeoutMs: 5_000, pollMs: 1, downloadFetch: replies(image()), ...deps });

async function failure(work: Promise<unknown>): Promise<Error & { status?: number }> {
  const error = await work.then(() => { throw new Error("expected a failure"); }, (cause: unknown) => cause as Error);
  const seen = `${error.message} ${JSON.stringify(error)} ${error.stack ?? ""} ${String(error.cause ?? "")}`;
  for (const secret of [KEY, SIGNATURE, "private-path"]) expect(seen).not.toContain(secret);
  return error;
}

afterEach(() => { vi.unstubAllEnvs(); });

describe("ElevenLabs image job", () => {
  it("creates the job, asks until it is complete, then downloads the image without the key", async () => {
    const fetchImpl = accepted(json({ id: "gen_1", status: "pending" }), json({ id: "gen_1", status: "generating" }), completed());
    const downloadFetch = replies(image());
    expect(await make({ fetchImpl, downloadFetch })).toEqual({ bytes: PNG, mime: "image/png" });

    const [created, ...polls] = fetchImpl.mock.calls;
    expect(String(created![0])).toBe(API);
    expect(created![1]).toMatchObject({ method: "POST", redirect: "error", headers: { "xi-api-key": KEY } });
    expect(JSON.parse(String(created![1]!.body))).toEqual({ model_id: "gpt-image-2.5-sunburst", prompt: "owl", aspect_ratio: "16:9", resolution: "1K" });
    expect(polls.map(([url]) => String(url))).toEqual([`${API}/gen_1`, `${API}/gen_1`, `${API}/gen_1`]);

    const [url, init] = downloadFetch.mock.calls[0]!;
    expect(String(url)).toBe(SIGNED_URL);
    expect(init!.redirect).toBe("manual");
    expect(JSON.stringify(init!.headers)).not.toContain(KEY);
    expect(Object.keys(init!.headers as Record<string, string>)).toEqual(["accept"]);
  });

  it("sends only the fields that a model has", async () => {
    const sent = async (model: string, draft: boolean) => {
      const fetchImpl = accepted(completed());
      await generateElevenLabsImage({ ...request, model, draft }, { timeoutMs: 5_000, pollMs: 1, fetchImpl, downloadFetch: replies(image()) });
      return JSON.parse(String(fetchImpl.mock.calls[0]![1]!.body));
    };
    const base = { prompt: "owl", aspect_ratio: "16:9" };
    expect(await sent("gpt-image-2", true)).toEqual({ ...base, model_id: "gpt-image-2", resolution: "1K", quality: "low" });
    expect(await sent("bytedance-seedream-5-lite", true)).toEqual({ ...base, model_id: "bytedance-seedream-5-lite", resolution: "2K" });
    expect(await sent("someone-new-1", true)).toEqual({ ...base, model_id: "someone-new-1" });
    expect(await sent("constructor", true)).toEqual({ ...base, model_id: "constructor" });
  });

  it.each(["../voices", "a/b", "gen?x=1", "", "x".repeat(129)])("refuses the generation id %j before it is used in a path", async (id) => {
    const fetchImpl = replies(json({ id, status: "pending" }));
    expect((await failure(make({ fetchImpl }))).message).toBe("ElevenLabs returned an invalid image response");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("keeps waiting through a rate limit, a server error and a lost connection", async () => {
    const fetchImpl = accepted(json({}, 429), json({}, 503), new TypeError("socket"), completed());
    expect((await make({ fetchImpl })).mime).toBe("image/png");
  });

  it("stops when the status requests keep failing", async () => {
    const fetchImpl = accepted(...Array.from({ length: 9 }, () => json({}, 503)));
    expect((await failure(make({ fetchImpl }))).message).toBe("ElevenLabs stopped answering while it made the image");
    expect(fetchImpl).toHaveBeenCalledTimes(6);
  });

  it("names the category of a failed job, never ElevenLabs' own text", async () => {
    const failed = (failure_reason: string) => accepted(json({ id: "gen_1", status: "failed", failure_reason, error_message: `bad ${KEY}` }));
    expect((await failure(make({ fetchImpl: failed("moderated") }))).message).toBe("ElevenLabs could not make the image (moderated, model gpt-image-2.5-sunburst)");
    expect((await failure(make({ fetchImpl: failed(KEY) }))).message).toContain("no reason given");
  });

  it("times out while the job is still running", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => json({ id: "gen_1", status: init?.method === "POST" ? "pending" : "generating" }));
    const error = await failure(make({ fetchImpl, timeoutMs: 60, pollMs: 5 }));
    expect(error).toMatchObject({ message: "Image generation timed out", status: 502 });
    expect(fetchImpl.mock.calls.length).toBeGreaterThan(1);
  });

  it("applies the same time limit to a download that never answers", async () => {
    const downloadFetch = vi.fn<typeof fetch>(() => new Promise(() => {}));
    expect((await failure(make({ fetchImpl: accepted(completed()), downloadFetch, timeoutMs: 60 }))).message).toBe("Image generation timed out");
  });

  it("applies the same time limit to a download that stalls halfway", async () => {
    const stalled = new ReadableStream<Uint8Array>({ start: (controller) => controller.enqueue(new Uint8Array(PNG.subarray(0, 8))) });
    expect((await failure(make({ fetchImpl: accepted(completed()), downloadFetch: replies(image(stalled)), timeoutMs: 60 }))).message).toBe("Image generation timed out");
  });

  it("stops when the caller cancels during the wait", async () => {
    const cancel = new AbortController();
    const fetchImpl = accepted(() => { cancel.abort(); return json({ id: "gen_1", status: "generating" }); }, completed());
    const error = await failure(make({ fetchImpl, cancel: cancel.signal }));
    expect(error).toMatchObject({ message: "Image generation was cancelled", status: 409 });
    expect(shouldUseFallback(error)).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

describe("ElevenLabs image download", () => {
  const refused = async (url: string) => {
    const downloadFetch = replies(image());
    const error = await failure(make({ fetchImpl: accepted(completed(url)), downloadFetch }));
    expect(downloadFetch).not.toHaveBeenCalled();
    expect(shouldUseFallback(error)).toBe(false);
    return error.message;
  };

  it.each([
    ["evil.example", "https://evil.example/private-path?sig=signed-secret"],
    ["storage.googleapis.com.evil.example", "https://storage.googleapis.com.evil.example/private-path"],
    ["bucket.storage.googleapis.com", "https://bucket.storage.googleapis.com/private-path"],
    ["storage.googleapis.com.", "https://storage.googleapis.com./private-path"],
    ["api.elevenlabs.io", "https://api.elevenlabs.io/private-path"],
    ["169.254.169.254", "https://169.254.169.254/private-path"],
    ["127.0.0.1", "https://127.0.0.1/private-path"],
  ])("refuses the host %s and names only the host", async (host, url) => {
    expect(await refused(url)).toBe(`ElevenLabs returned an image on a host that is not allowed (${host}), so it was not downloaded`);
  });

  it.each([
    "http://storage.googleapis.com/private-path", "https://storage.googleapis.com:8443/private-path",
    "https://signed-secret@storage.googleapis.com/private-path", "https://user:signed-secret@storage.googleapis.com/private-path",
  ])("refuses an unsafe address on the allowed host", async (url) => {
    expect(await refused(url)).toBe("ElevenLabs returned an unsafe image address, so it was not downloaded");
  });

  it("refuses text that is not an address", async () => {
    expect(await refused("private-path")).toBe("ElevenLabs returned an invalid image address");
  });

  it.each(["127.0.0.1", "10.1.2.3", "192.168.1.5", "169.254.169.254", "::1", "fe80::1", "fd00::1"])("refuses the allowed host when it resolves to %s", async (address) => {
    const downloadFetch = publicFetch({ allowLoopback: false, lookup: async () => [{ address, family: address.includes(":") ? 6 : 4 }] });
    expect((await failure(make({ fetchImpl: accepted(completed()), downloadFetch }))).message)
      .toBe("storage.googleapis.com did not resolve to a public internet address, so the ElevenLabs image was not downloaded");
  });

  it("refuses a private address that DNS gives only when the connection opens", async () => {
    const lookup = vi.fn(async () => [{ address: lookup.mock.calls.length === 1 ? "142.250.74.27" : "127.0.0.1", family: 4 }]);
    const downloadFetch = publicFetch({ allowLoopback: false, lookup });
    expect((await failure(make({ fetchImpl: accepted(completed()), downloadFetch }))).message).toContain("did not resolve to a public internet address");
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it.each([301, 302, 303, 307, 308])("refuses a redirect (HTTP %i), even to the same host", async (status) => {
    const downloadFetch = replies(new Response(null, { status, headers: { location: SIGNED_URL } }));
    expect((await failure(make({ fetchImpl: accepted(completed()), downloadFetch }))).message).toBe("The ElevenLabs image download was redirected, so it was stopped");
    expect(downloadFetch).toHaveBeenCalledTimes(1);
  });

  const downloadFailure = async (response: Response | Error) => (await failure(make({ fetchImpl: accepted(completed()), downloadFetch: replies(response) }))).message;

  it("refuses a file over the size limit, declared or not", async () => {
    expect(await downloadFailure(image(new Uint8Array(PNG), { "content-type": "image/png", "content-length": String(IMAGE_MAX_BYTES + 1) }))).toBe("Generated image exceeded the response limit");
    const chunk = new Uint8Array(1024 * 1024);
    let sent = 0;
    const endless = new ReadableStream<Uint8Array>({ pull: (controller) => { sent += 1; controller.enqueue(chunk); } });
    expect(await downloadFailure(image(endless))).toBe("Generated image exceeded the response limit");
    expect(sent).toBeLessThan(IMAGE_MAX_BYTES / chunk.length + 4);
  });

  it("refuses a wrong content type and bytes that are not the image they claim to be", async () => {
    const message = "The ElevenLabs download is not a PNG, JPEG or WebP image";
    for (const type of ["text/html", "image/svg+xml", "image/gif", "application/octet-stream"]) expect(await downloadFailure(image(new Uint8Array(PNG), { "content-type": type })), type).toBe(message);
    expect(await downloadFailure(image("<html>", { "content-type": "image/png" }))).toBe(message);
    expect(await downloadFailure(image("GIF89a", { "content-type": "image/png" }))).toBe(message);
    expect(await downloadFailure(image("", { "content-type": "image/png" }))).toBe(message);
  });

  it("gives only the status or the host when the download fails", async () => {
    expect(await downloadFailure(new Response(`<Error>${SIGNED_URL}</Error>`, { status: 403 }))).toBe("The ElevenLabs image download failed (HTTP 403)");
    expect(await downloadFailure(new TypeError(`fetch failed ${SIGNED_URL}`))).toBe("Could not download the ElevenLabs image from storage.googleapis.com");
  });
});

describe("ElevenLabs as the base or the backup", () => {
  const withBackup: ImageCredentials = {
    imageGen: { primary: { provider: "elevenlabs" }, fallback: { provider: "xai" } }, tts: { key: KEY }, xai: { key: "xai-secret" },
  };
  const backupImage = () => json({ data: [{ b64_json: PNG.toString("base64") }] });

  it.each([401, 402, 403, 429])("moves to the backup when ElevenLabs refuses the job with HTTP %i", async (status) => {
    const fetchImpl = replies(json({ detail: KEY }, status), backupImage());
    const made = await generateImage(withBackup, { prompt: "owl" }, { fetchImpl });
    expect(made).toMatchObject({ provider: "xai", usedFallback: true, baseError: `ElevenLabs image generation failed (HTTP ${status}, model gpt-image-2.5-sunburst)` });
    expect(JSON.stringify(fetchImpl.mock.calls[1])).not.toContain(KEY);
  });

  it("moves to the backup when the connection to ElevenLabs is refused", async () => {
    const fetchImpl = replies(Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }), backupImage());
    expect((await generateImage(withBackup, { prompt: "owl" }, { fetchImpl })).baseError).toBe("Could not reach ElevenLabs image generation");
  });

  it.each([400, 410, 422, 500, 503])("stays on ElevenLabs when it answers HTTP %i", async (status) => {
    const fetchImpl = replies(json({}, status), backupImage());
    await failure(generateImage(withBackup, { prompt: "owl" }, { fetchImpl }));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([401, 402, 403, 410])("stays on ElevenLabs when a status request answers HTTP %i, because the job was accepted", async (status) => {
    const error = await failure(make({ fetchImpl: accepted(json({ detail: KEY }, status)) }));
    expect(error.message).toBe(`ElevenLabs did not report on the image it was making (HTTP ${status}, model gpt-image-2.5-sunburst)`);
    expect(shouldUseFallback(error)).toBe(false);
  });

  it("keeps asking when the accepted job is not known yet", async () => {
    expect(await make({ fetchImpl: accepted(json({}, 404), json({}, 404), completed()) })).toEqual({ bytes: PNG, mime: "image/png" });
  });

  it("marks a failure as possibly charged only once ElevenLabs accepted the job", async () => {
    const charged = { mayBeCharged: true };
    expect(await failure(make({ fetchImpl: accepted(completed("https://example.com/a.png")) }))).toMatchObject(charged);
    expect(await failure(make({ fetchImpl: replies(json({}, 422)) }))).not.toMatchObject(charged);
    const asBackup: ImageCredentials = { tts: { key: KEY }, imageGen: { primary: { provider: "openai" }, fallback: { provider: "elevenlabs" } } };
    const fetchImpl = accepted(json({ id: "gen_1", status: "failed" }));
    expect(await failure(generateImage(asBackup, { prompt: "owl" }, { fetchImpl }))).toMatchObject(charged);
  });

  it("never starts the backup for a job that failed after ElevenLabs accepted it", async () => {
    const fetchImpl = accepted(json({ id: "gen_1", status: "failed", failure_reason: "internal_error", error_message: "x" }), backupImage());
    await failure(generateImage(withBackup, { prompt: "owl" }, { fetchImpl }));
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  }, 10_000);

  it("works as the backup of another provider", async () => {
    const fetchImpl = accepted(json({}, 410));
    const cfg: ImageCredentials = { imageGen: { primary: { provider: "openai" }, fallback: { provider: "elevenlabs" } }, tts: { key: KEY } };
    expect((await failure(generateImage(cfg, { prompt: "owl" }, { fetchImpl }))).message).toContain("the base first failed: Add an OpenAI image API key first");
    expect(String(fetchImpl.mock.calls[0]![0])).toBe(API);
  }, 10_000);

  it("refuses an animated GIF and an edit before any request, so a backup that can may do it", async () => {
    const fetchImpl = replies();
    const cfg: ImageCredentials = { imageGen: { primary: { provider: "elevenlabs" } }, tts: { key: KEY } };
    const gif = await failure(generateImage(cfg, { prompt: "owl", gif: {} }, { fetchImpl }));
    const edit = await failure(generateImage(cfg, { prompt: "owl", edit: { image: { bytes: PNG, mime: "image/png" } } }, { fetchImpl }));
    expect([gif, edit].map(shouldUseFallback)).toEqual([true, true]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("the ElevenLabs key for images", () => {
  const chosen = { imageGen: { primary: { provider: "elevenlabs" as const } } };

  it("is the saved voice key: with only that key, images are ready", () => {
    expect(imageGenerationReady({ ...chosen, tts: { key: KEY } })).toBe(true);
    expect(avatarImageStatus({ ...chosen, tts: { key: KEY } })).toMatchObject({ provider: "elevenlabs", configured: true, elevenlabsConfigured: true, model: "gpt-image-2.5-sunburst" });
    expect(JSON.stringify(avatarImageStatus({ ...chosen, tts: { key: KEY } }))).not.toContain(KEY);
  });

  it("names ElevenLabs when it is missing", async () => {
    const error = await failure(generateImage(chosen, { prompt: "owl" }, { fetchImpl: replies() }));
    expect(error).toMatchObject({ message: "Add an ElevenLabs API key first", status: 409 });
    expect(shouldUseFallback(error)).toBe(true);
  });

  it("is never the voice token that comes with a Cloud plan", () => {
    vi.stubEnv("SEIRA_CLOUD_VOICE_URL", "https://relay.example/v1");
    vi.stubEnv("SEIRA_CLOUD_VOICE_TOKEN", "included-token");
    const slot = { provider: "elevenlabs" as const, model: "gpt-image-2" };
    expect(imageSlotConfigured({}, slot)).toBe(false);
    expect(imageSlotConfigured({ tts: { key: "included-token" } }, slot)).toBe(false);
    expect(imageSlotConfigured({ tts: { key: KEY } }, slot)).toBe(true);
  });

  it("is refused as a model ID", () => {
    const patch = imageGenPatchSchema.parse({ primary: { provider: "elevenlabs", model: KEY } });
    expect(() => keepKeysOutOfImageModels({ tts: { key: KEY }, imageGen: {} }, patch)()).toThrow("This is an API key, not a model ID");
  });

  it("offers no model that ElevenLabs has retired", () => {
    const ids = IMAGE_MODEL_CHOICES.elevenlabs.map((choice) => choice.id);
    expect(ids).toEqual(expect.arrayContaining(["gpt-image-2.5-sunburst", "gpt-image-2.5-flare", "bytedance-seedream-5-lite", "bytedance-seedream-5-pro"]));
    expect(ids).not.toEqual(expect.arrayContaining(["gpt-image-1"]));
    expect(ids).not.toEqual(expect.arrayContaining(["gpt-image-1.5"]));
  });

  it("is tested with a list request that makes no image", async () => {
    const fetchImpl = replies(json({ generations: [] }));
    expect(await testElevenLabsImageKey(KEY, fetchImpl)).toEqual({ ok: true, check: "authentication" });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe(`${API}?page_size=1`);
    expect(init!.method ?? "GET").toBe("GET");
    for (const status of [401, 402, 403]) expect(await testElevenLabsImageKey(KEY, replies(json({ detail: KEY }, status)))).toEqual({ ok: false, reason: "rejected", status });
    expect(await testElevenLabsImageKey(KEY, replies(json({}, 500)))).toEqual({ ok: false, reason: "unexpected", status: 500 });
    expect(await testElevenLabsImageKey(KEY, replies(new TypeError(KEY)))).toEqual({ ok: false, reason: "unreachable" });
  });
});
