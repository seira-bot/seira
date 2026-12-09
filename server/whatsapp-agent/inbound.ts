import { createHash } from "node:crypto";
import type { WaAgentClient, WaInboundMedia, WaInboundMessage } from "./client.ts";

const MEDIA_MAX_BYTES = 16_000_000;
const NOT_ARRIVED = "(A file from WhatsApp did not arrive complete, so it is not attached.)";

export interface InboundDeps {
  client: Pick<WaAgentClient, "mediaInfo" | "downloadMedia">;
  saveImage(bytes: Buffer, mime: string): { path: string; mime: string };
  saveFile(bytes: Buffer, name: string, mime: string): Promise<{ path: string; name: string; mime: string }>;
  transcribe?: ((audio: Buffer, mime: string) => Promise<string | null>) | null;
}

export type InboundLine =
  | { kind: "turn"; text: string }
  | { kind: "unsupported" }
  | { kind: "ignore" };

const MEDIA_TYPES = ["image", "sticker", "video", "audio", "document"] as const;
type MediaType = (typeof MEDIA_TYPES)[number];

const escapeAttribute = (value: string): string =>
  value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** Security: the tag names a stored file for the turn to load, so a person's typed copy of it never reaches the turn. */
export function neutralizeAttachmentTags(text: string): string {
  return text.replace(/<(\s*attached-(?:image|file))/gi, "($1");
}

function fileName(type: MediaType, media: WaInboundMedia, mime: string): string {
  const given = media.filename?.trim();
  if (given) return given;
  const subtype = mime.split(";")[0]!.split("/")[1]?.trim().replace(/[^a-z0-9]/gi, "") ?? "";
  return `whatsapp-${type}${subtype ? `.${subtype}` : ""}`;
}

function digestMatches(bytes: Buffer, media: WaInboundMedia, hexFromInfo: string | undefined): boolean {
  const hash = createHash("sha256").update(bytes);
  if (media.sha256) return hash.digest("base64") === media.sha256;
  if (hexFromInfo) return hash.digest("hex") === hexFromInfo.toLowerCase();
  return true;
}

interface Fetched {
  tag: string | null;
  transcript: string | null;
}

async function fetchMedia(type: MediaType, media: WaInboundMedia, deps: InboundDeps): Promise<Fetched | null> {
  try {
    const info = await deps.client.mediaInfo(media.id);
    const bytes = await deps.client.downloadMedia(info.url, MEDIA_MAX_BYTES);
    if (!digestMatches(bytes, media, info.sha256Hex)) return null;
    const mime = info.mimeType ?? media.mime_type ?? "application/octet-stream";
    const name = fileName(type, media, mime);
    const saved = type === "image" || type === "sticker"
      ? { ...deps.saveImage(bytes, mime), name }
      : await deps.saveFile(bytes, name, mime);
    const tagName = type === "image" || type === "sticker" ? "attached-image" : "attached-file";
    const tag = `<${tagName} path="${escapeAttribute(saved.path)}" name="${escapeAttribute(saved.name)}" />`;
    let transcript: string | null = null;
    if (type === "audio" && media.voice === true && deps.transcribe) {
      transcript = await deps.transcribe(bytes, mime).catch(() => null);
    }
    return { tag, transcript };
  } catch {
    return null;
  }
}

export async function inboundLine(message: WaInboundMessage, deps: InboundDeps): Promise<InboundLine> {
  if (message.type === "reaction") return { kind: "ignore" };
  if (message.type === "text") {
    const body = neutralizeAttachmentTags(message.text?.body ?? "").trim();
    return body ? { kind: "turn", text: body } : { kind: "ignore" };
  }
  const type = MEDIA_TYPES.find((candidate) => candidate === message.type);
  if (!type) return { kind: "unsupported" };
  const media = message[type];
  if (!media) return { kind: "unsupported" };

  const parts: string[] = [];
  const caption = neutralizeAttachmentTags(media.caption ?? "").trim();
  if (caption) parts.push(caption);
  const fetched = await fetchMedia(type, media, deps);
  if (!fetched) {
    parts.push(NOT_ARRIVED);
  } else {
    if (fetched.transcript?.trim()) {
      parts.push(`Voice note: "${neutralizeAttachmentTags(fetched.transcript.trim())}"`);
    }
    if (fetched.tag) parts.push(fetched.tag);
  }
  return { kind: "turn", text: parts.join("\n\n") };
}
