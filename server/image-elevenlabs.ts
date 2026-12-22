import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";

import type { ImageProviderTest } from "../shared/image-generation.ts";
import { IMAGE_MAX_BYTES } from "./attachments.ts";
import { sniffRaster } from "./generated-image.ts";
import { LinkedServerDestinationError, publicFetch } from "./host/linked-servers-egress.ts";
import { boundedImageBody, failImage, NOT_STARTED_STATUSES, unreached } from "./image-provider-http.ts";
import { elevenLabsProviderApi, voiceCredential } from "./included-services.ts";

/** Security: the only hosts a finished image is downloaded from, matched exactly. ElevenLabs' Image & Video quickstart
 * and OpenAPI examples show `content_url` on this Google Cloud Storage host. Other customers' buckets share it, so the
 * downloaded bytes stay untrusted. */
export const ELEVENLABS_IMAGE_HOSTS: readonly string[] = ["storage.googleapis.com"];

/** ElevenLabs asks for at most one status request every two seconds for an image. */
const POLL_MS = 2_000;
const MAX_POLL_FAILURES = 4;
const MAX_JSON_BYTES = 256 * 1024;
const DOWNLOAD_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);

/** ElevenLabs refuses a request with a field that the model does not have, so a typed model outside this list gets none. */
const MODEL_FIELDS: Readonly<Record<string, { resolution?: "1K" | "2K"; quality?: true }>> = {
  "gpt-image-2": { resolution: "1K", quality: true },
  "gpt-image-2.5-flare": { resolution: "1K", quality: true },
  "gpt-image-2.5-sunburst": { resolution: "1K", quality: true },
  "gpt-image-2.6-flare": { resolution: "1K", quality: true },
  "gpt-image-2.6-sunburst": { resolution: "1K", quality: true },
  "gemini-3-pro-image": { resolution: "1K" },
  "gemini-3.1-flash-image": { resolution: "1K" },
  "bytedance-seedream-5-pro": { resolution: "1K" },
  "bytedance-seedream-5-lite": { resolution: "2K" },
};

const createdSchema = z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/) });
const FAILURE_REASONS = ["timeout", "model_error", "moderated", "invalid_parameters", "dependency_failed", "charging_failed", "internal_error"] as const;
const generationSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending") }),
  z.object({ status: z.literal("generating") }),
  z.object({ status: z.literal("completed"), content_url: z.string().min(1).max(8192) }),
  z.object({ status: z.literal("failed"), failure_reason: z.enum(FAILURE_REASONS).optional().catch(undefined) }),
]);

export interface ElevenLabsImageRequest {
  key: string;
  model: string;
  prompt: string;
  aspect: "1:1" | "16:9" | "9:16";
  draft?: boolean;
}

export interface ElevenLabsImageDeps {
  /** One limit for the create request, the wait and the download together. */
  timeoutMs: number;
  cancel?: AbortSignal;
  fetchImpl?: typeof fetch;
  downloadFetch?: typeof fetch;
  pollMs?: number;
}

/** The person's own ElevenLabs key. Security: a plan's included voice token goes only to its relay, never here. */
export function ownElevenLabsKey(saved: string | undefined): string | undefined {
  const credential = voiceCredential(saved?.trim() || undefined);
  return credential && !credential.included ? credential.token : undefined;
}

const imagesUrl = () => `${elevenLabsProviderApi()}/flows/image`;

const downloadFromPublicHost = publicFetch({ allowLoopback: false });

/** Security: messages may name the host, never the URL, because its path and query hold the signature. */
function checkedDownloadUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    failImage("ElevenLabs returned an invalid image address", 502);
  }
  if (!ELEVENLABS_IMAGE_HOSTS.includes(url.hostname)) {
    failImage(`ElevenLabs returned an image on a host that is not allowed (${url.hostname.slice(0, 253) || "none"}), so it was not downloaded`, 502);
  }
  if (url.protocol !== "https:" || url.port || url.username || url.password) {
    failImage("ElevenLabs returned an unsafe image address, so it was not downloaded", 502);
  }
  return url;
}

type ElevenLabsImage = { bytes: Buffer; mime: "image/png" | "image/jpeg" | "image/webp" };

export async function generateElevenLabsImage(request: ElevenLabsImageRequest, deps: ElevenLabsImageDeps): Promise<ElevenLabsImage> {
  let accepted = false;
  try {
    return await runImageJob(request, deps, () => { accepted = true; });
  } catch (error) {
    if (accepted && error instanceof Error) Object.assign(error, { mayBeCharged: true });
    throw error;
  }
}

async function runImageJob(
  { key, model, prompt, aspect, draft }: ElevenLabsImageRequest,
  { timeoutMs, cancel, fetchImpl = fetch, downloadFetch = downloadFromPublicHost, pollMs = POLL_MS }: ElevenLabsImageDeps,
  onAccepted: () => void,
): Promise<ElevenLabsImage> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = cancel ? AbortSignal.any([timeout, cancel]) : timeout;
  // A DNS lookup cannot be aborted, so each step also races the signal.
  const stopped = new Promise<never>((_resolve, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  stopped.catch(() => undefined);
  const step = <T>(work: Promise<T>): Promise<T> => Promise.race([work, stopped]);
  const failIfStopped = () => {
    if (!signal.aborted) return;
    if (cancel?.aborted && !timeout.aborted) failImage("Image generation was cancelled", 409);
    failImage("Image generation timed out", 502);
  };
  const discard = (response: Response) => void response.body?.cancel().catch(() => undefined);
  const readBody = async (response: Response, maxBytes: number): Promise<Buffer> => {
    try {
      return await step(boundedImageBody(response, maxBytes));
    } catch (error) {
      failIfStopped();
      throw error;
    }
  };
  const parseJson = <T>(bytes: Buffer, schema: z.ZodType<T>): T => {
    let body: unknown;
    try {
      body = JSON.parse(bytes.toString("utf8"));
    } catch {
      failImage("ElevenLabs returned an invalid image response", 502);
    }
    const parsed = schema.safeParse(body);
    if (!parsed.success) failImage("ElevenLabs returned an invalid image response", 502);
    return parsed.data;
  };

  const fields = Object.hasOwn(MODEL_FIELDS, model) ? MODEL_FIELDS[model]! : {};
  let created: Response;
  try {
    created = await step(fetchImpl(imagesUrl(), {
      method: "POST",
      headers: { "xi-api-key": key, "content-type": "application/json" },
      body: JSON.stringify({
        model_id: model, prompt, aspect_ratio: aspect,
        ...(fields.resolution && { resolution: fields.resolution }), ...(fields.quality && draft && { quality: "low" }),
      }),
      redirect: "error",
      signal,
    }));
  } catch (error) {
    failIfStopped();
    failImage("Could not reach ElevenLabs image generation", 502, unreached(error));
  }
  if (!created.ok) {
    discard(created);
    failImage(`ElevenLabs image generation failed (HTTP ${created.status}, model ${model})`, created.status === 401 ? 401 : 502,
      NOT_STARTED_STATUSES.has(created.status));
  }
  onAccepted();
  const { id } = parseJson(await readBody(created, MAX_JSON_BYTES), createdSchema);

  const status = async (): Promise<z.output<typeof generationSchema> | null> => {
    let response: Response;
    try {
      response = await step(fetchImpl(`${imagesUrl()}/${encodeURIComponent(id)}`, { headers: { "xi-api-key": key }, redirect: "error", signal }));
    } catch {
      failIfStopped();
      return null;
    }
    if (!response.ok) {
      discard(response);
      // A job can be unknown for a moment after it is accepted.
      if (response.status === 404 || response.status === 429 || response.status >= 500) return null;
      failImage(`ElevenLabs did not report on the image it was making (HTTP ${response.status}, model ${model})`, 502);
    }
    const body = await readBody(response, MAX_JSON_BYTES).catch(() => {
      failIfStopped();
      return null;
    });
    return body && parseJson(body, generationSchema);
  };
  let contentUrl: string | undefined;
  for (let failures = 0; contentUrl === undefined;) {
    await delay(pollMs * 2 ** Math.min(failures, 2), undefined, { signal }).catch(failIfStopped);
    const generation = await status();
    if (!generation) {
      failures += 1;
      if (failures > MAX_POLL_FAILURES) failImage("ElevenLabs stopped answering while it made the image", 502);
      continue;
    }
    failures = 0;
    if (generation.status === "failed") failImage(`ElevenLabs could not make the image (${generation.failure_reason ?? "no reason given"}, model ${model})`, 502);
    if (generation.status === "completed") contentUrl = generation.content_url;
  }

  const url = checkedDownloadUrl(contentUrl);
  let download: Response;
  try {
    download = await step(downloadFetch(url, { headers: { accept: [...DOWNLOAD_TYPES].join(", ") }, redirect: "manual", signal }));
  } catch (error) {
    failIfStopped();
    if (error instanceof LinkedServerDestinationError || (error as { cause?: unknown } | null)?.cause instanceof LinkedServerDestinationError) {
      failImage(`${url.hostname} did not resolve to a public internet address, so the ElevenLabs image was not downloaded`, 502);
    }
    failImage(`Could not download the ElevenLabs image from ${url.hostname}`, 502);
  }
  if (download.type === "opaqueredirect" || (download.status >= 300 && download.status < 400)) {
    discard(download);
    failImage("The ElevenLabs image download was redirected, so it was stopped", 502);
  }
  if (!download.ok) {
    discard(download);
    failImage(`The ElevenLabs image download failed (HTTP ${download.status})`, 502);
  }
  const type = download.headers.get("content-type")?.split(";")[0]!.trim().toLowerCase() ?? "";
  if (!DOWNLOAD_TYPES.has(type)) {
    discard(download);
    failImage("The ElevenLabs download is not a PNG, JPEG or WebP image", 502);
  }
  const bytes = await readBody(download, IMAGE_MAX_BYTES);
  const mime = sniffRaster(bytes);
  if (!mime || mime === "image/gif") failImage("The ElevenLabs download is not a PNG, JPEG or WebP image", 502);
  return { bytes, mime };
}

/** Lists at most one earlier generation: this makes no image, and unlike a voices request it needs the key's image access. */
export async function testElevenLabsImageKey(key: string, fetchImpl: typeof fetch = fetch): Promise<ImageProviderTest> {
  try {
    const response = await fetchImpl(`${imagesUrl()}?page_size=1`, {
      headers: { "xi-api-key": key }, redirect: "error", signal: AbortSignal.timeout(10_000),
    });
    await response.body?.cancel().catch(() => undefined);
    if (response.ok) return { ok: true, check: "authentication" };
    return { ok: false, reason: [401, 402, 403].includes(response.status) ? "rejected" : "unexpected", status: response.status };
  } catch {
    return { ok: false, reason: "unreachable" };
  }
}
