import { statSync } from "node:fs";
import { basename, extname, join } from "node:path";

import { DOCUMENT_LIMITS as L } from "../../shared/document.ts";
import { ATTACHMENTS_DIR, attachmentExists, deleteAttachment, extensionForMime, readAttachment, saveImage, saveImageUpload } from "../attachments.ts";
import { sniffRaster, type DecodedGeneratedImage } from "../generated-image.ts";
import { PublicError } from "../public-error.ts";
import type { Message } from "../store.ts";
import { extractTurnImages } from "../turn-images.ts";

export interface PictureInfo { mime: DecodedGeneratedImage["mime"]; width: number; height: number }

const PICTURE_PATH = /\.(?:png|jpe?g|gif|webp)$/i;
/** JPEG markers that start a frame and so carry the picture's size. */
const FRAME = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

function jpegSize(bytes: Buffer): [number, number] | null {
  let at = 2;
  while (at + 9 <= bytes.length) {
    if (bytes[at] !== 0xff) return null;
    const marker = bytes[at + 1]!;
    if (marker === 0xff) { at += 1; continue; }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { at += 2; continue; }
    if (FRAME.has(marker)) return [bytes.readUInt16BE(at + 7), bytes.readUInt16BE(at + 5)];
    const length = bytes.readUInt16BE(at + 2);
    if (marker === 0xd9 || marker === 0xda || length < 2) return null;
    at += 2 + length;
  }
  return null;
}

function webpSize(bytes: Buffer): [number, number] | null {
  if (bytes.length < 30) return null;
  const format = bytes.toString("latin1", 12, 16);
  if (format === "VP8X") return [bytes.readUIntLE(24, 3) + 1, bytes.readUIntLE(27, 3) + 1];
  if (format === "VP8 " && bytes.readUIntBE(23, 3) === 0x9d012a) return [bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff];
  if (format !== "VP8L" || bytes[20] !== 0x2f) return null;
  const bits = bytes.readUInt32LE(21);
  return [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1];
}

/** What the bytes themselves say a picture is: its type and size in pixels. Null for anything but a PNG, JPEG, GIF or WebP. */
export function pictureInfo(bytes: Buffer): PictureInfo | null {
  const mime = sniffRaster(bytes);
  if (!mime) return null;
  const size: [number, number] | null = mime === "image/png"
    ? (bytes.length >= 33 && bytes.toString("latin1", 12, 16) === "IHDR" ? [bytes.readUInt32BE(16), bytes.readUInt32BE(20)] : null)
    : mime === "image/gif" ? (bytes.length >= 13 ? [bytes.readUInt16LE(6), bytes.readUInt16LE(8)] : null)
    : mime === "image/jpeg" ? jpegSize(bytes) : webpSize(bytes);
  return size && size[0] > 0 && size[1] > 0 ? { mime, width: size[0], height: size[1] } : null;
}

/** Security: the stored type comes from the bytes, never from what the sender says, so an SVG or a page is never served as a picture. */
function checked(bytes: Buffer): PictureInfo {
  if (bytes.length > L.pictureBytes) throw new PublicError("This picture is larger than 10 MB.", 413);
  const info = pictureInfo(bytes);
  if (!info) throw new PublicError("Use a PNG, JPEG, GIF or WebP picture.", 400);
  if (info.width * info.height > L.picturePixels) throw new PublicError(`This picture has too many pixels: at most ${L.picturePixels / 1_000_000} megapixels.`, 400);
  return info;
}

type ChatMessage = Pick<Message, "role" | "text" | "attachments">;
/** The name of a stored picture, wherever it stands in a text. */
const STORED_NAME = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.(?:png|jpg|gif|webp)/g;
const nameOf = (path: string) => path.split(/[\\/]/).at(-1)!;

/** The stored pictures a conversation shows, as one write sees them. */
export interface ChatPictures {
  has(name: string): boolean;
  /** The picture at a place, 1 for the newest. */
  at(place: number): string | undefined;
  count(): number;
}

/** The pictures a person sent and those in a message's attachments. The chat is loaded at most once, and a message is
 * parsed at most once and only when its text holds a picture's name, because parsing a whole chat stops the server.
 * Security: a bot's own text can name any file, so only a person's text counts. */
export function chatPictures(load: () => readonly ChatMessage[], extract = extractTurnImages): ChatPictures {
  let messages: readonly ChatMessage[] | null = null;
  const all = () => messages ??= load();
  const parsed = new Map<ChatMessage, string[]>();
  const sent = (message: ChatMessage): string[] => {
    let names = parsed.get(message);
    if (!names) parsed.set(message, names = extract(message.text!, { maxCount: Infinity, maxBytes: Infinity }).images.map((image) => nameOf(image.path)));
    return names;
  };
  const written = (message: ChatMessage): string[] => message.role === "user" && message.text ? message.text.match(STORED_NAME) ?? [] : [];
  const attached = (message: ChatMessage): string[] => (message.attachments ?? []).filter((one) => one.kind === "image").map((one) => nameOf(one.path));

  let holders: Map<string, ChatMessage[]> | null = null;
  const attachments = new Set<string>();
  const index = () => {
    if (holders) return holders;
    holders = new Map();
    for (const message of all()) {
      for (const name of attached(message)) attachments.add(name);
      for (const name of new Set(written(message))) {
        const holding = holders.get(name);
        if (holding) holding.push(message);
        else holders.set(name, [message]);
      }
    }
    return holders;
  };

  const newest: string[] = [], seen = new Set<string>();
  let left: number | null = null;
  const find = (places: number) => {
    left ??= all().length;
    while (left > 0 && newest.length < places) {
      const message = all()[--left]!;
      for (const name of [...(written(message).length ? sent(message) : []), ...attached(message)].reverse()) {
        if (seen.has(name)) continue;
        seen.add(name);
        if (attachmentExists(name)) newest.push(name);
      }
    }
  };
  return {
    has: (name) => {
      const texts = index().get(name) ?? [];
      return attachments.has(name) || texts.some((message) => sent(message).includes(name));
    },
    at: (place) => { find(place); return newest[place - 1]; },
    count: () => { find(Infinity); return newest.length; },
  };
}

/** The pictures one write in a conversation may use. */
export interface WritePictures {
  /** The stored pictures the conversation shows. */
  chat: ChatPictures;
  /** Whether a document of this conversation may show the stored picture. */
  allowed(name: string): boolean;
}

export interface DocumentPictures {
  /** Take one for each write, not for each picture: it reads the chat once. */
  forWrite(threadId: string): WritePictures;
  /** Stores an uploaded picture and returns its name. */
  save(bytes: Buffer, uploadId?: string): Promise<string>;
  /** Stores a picture file a bot names by its path and returns its name. */
  take(path: string, copy: (path: string) => Promise<string>): Promise<string>;
  /** Gives up a stored picture that no document took. */
  discard(threadId: string, name: string): void;
  /** The picture's bytes. Null, without reading them, when there are more than `most`. */
  read(name: string, most: number): Buffer | null;
}

/** The pictures of documents, kept in the attachment store like those of messages and whiteboards. */
export function createDocumentPictures(deps: Pick<DocumentPictures, "discard"> & { messages(threadId: string): readonly ChatMessage[]; hasPicture(threadId: string, name: string): boolean }): DocumentPictures {
  return {
    forWrite: (threadId) => {
      const chat = chatPictures(() => deps.messages(threadId));
      return { chat, allowed: (name) => attachmentExists(name) && (deps.hasPicture(threadId, name) || chat.has(name)) };
    },
    discard: deps.discard,
    read: (name, most) => attachmentExists(name) && statSync(join(ATTACHMENTS_DIR, name)).size <= most ? readAttachment(name)?.bytes ?? null : null,
    save: async (bytes, uploadId) => basename((await saveImageUpload(bytes, checked(bytes).mime, uploadId)).path),
    take: async (path, copy) => {
      if (!PICTURE_PATH.test(path)) throw new PublicError("Use a PNG, JPEG, GIF or WebP picture.", 400);
      const stored = await copy(path);
      let kept = false;
      try {
        const bytes = readAttachment(basename(stored))?.bytes ?? Buffer.alloc(0);
        const { mime } = checked(bytes);
        kept = extensionForMime(mime) === extname(stored);
        return kept ? basename(stored) : basename(saveImage(bytes, mime).path);
      } finally {
        if (!kept) deleteAttachment(stored);
      }
    },
  };
}
