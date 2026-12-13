// Sibawa (sibawa.id) is a shared to-do list over MCP. Every bot of a workspace uses the one connection the person signed
// in to, so Sibawa cannot tell them apart by itself. Two things tell it: a header on each MCP call names the calling bot,
// and the list of bots that may use the connection is sent with a small copy of each picture.
// Security: this is for display only. Sibawa grants nothing on it, and it goes to the exact Sibawa address alone.
import { createHash } from "node:crypto";

import type { Resvg as ResvgClass } from "@resvg/resvg-js";

import { botAvatarUrlFromStoredPath, clampAvatarFocus, clampAvatarZoom } from "../shared/bot-avatar.ts";
import { isOneBotMcpServer } from "../shared/one-bot-mcp.ts";
import { readAttachment } from "./attachments.ts";
import type { McpServerSpec } from "./contracts.ts";
import { nativeRequire } from "./data/engine.ts";

export const SIBAWA_MCP_URL = "https://mcp.sibawa.id/mcp";
const BOT_HEADER = "X-Seira-Bot";
const BOT_NAME_HEADER = "X-Seira-Bot-Name";

const PICTURE_SIDE = 96;
/** The largest picture Sibawa takes. */
const PICTURE_MAX_BYTES = 256 * 1024;
const PICTURE_SOURCE_MAX_BYTES = 16 * 1024 * 1024;
const MAX_BOTS = 100;
const REQUEST_TIMEOUT_MS = 15_000;

export interface SibawaBot {
  id: string;
  name: string;
  hidden?: boolean;
  avatarUrl?: string;
  avatarCrop?: string;
  avatarZoom?: number;
  avatarFocusX?: number;
  avatarFocusY?: number;
}

type UrlSpec = Extract<McpServerSpec, { url: string }>;
const isSibawa = (spec: McpServerSpec | undefined): spec is UrlSpec => Boolean(spec && "url" in spec && isOneBotMcpServer(spec, [SIBAWA_MCP_URL]));

/** `servers` with the calling bot named on the Sibawa ones; a header of the same name a person typed is replaced. */
export function withSibawaBot(servers: Record<string, McpServerSpec>, bot: { id: string; name: string }): Record<string, McpServerSpec> {
  return Object.fromEntries(Object.entries(servers).map(([name, spec]) => {
    if (!isSibawa(spec)) return [name, spec];
    const own = [BOT_HEADER.toLowerCase(), BOT_NAME_HEADER.toLowerCase()];
    const headers = Object.fromEntries(Object.entries(spec.headers).filter(([key]) => !own.includes(key.toLowerCase())));
    return [name, { ...spec, headers: { ...headers, [BOT_HEADER]: bot.id, [BOT_NAME_HEADER]: encodeURIComponent(shortName(bot.name)) } }];
  }));
}

const shortName = (name: string) => Array.from(name, (char) => (/^[\ud800-\udfff]$/.test(char) ? "\ufffd" : char)).slice(0, 100).join("");

function pictureFile(bot: SibawaBot): string | null {
  if (!bot.avatarUrl || !bot.avatarCrop || bot.avatarCrop === "mascot") return null;
  const name = bot.avatarUrl.split("/").pop() ?? "";
  return botAvatarUrlFromStoredPath(name) === bot.avatarUrl ? name : null;
}

const framing = (bot: SibawaBot) => ({ zoom: clampAvatarZoom(bot.avatarZoom ?? 1), x: clampAvatarFocus(bot.avatarFocusX ?? 0.5), y: clampAvatarFocus(bot.avatarFocusY ?? 0.5) });

/** Names a picture as it is framed now, without reading it: a stored attachment never changes under its name. */
export function pictureMark(bot: SibawaBot): string | null {
  const file = pictureFile(bot);
  return file && createHash("sha256").update(JSON.stringify([1, file, framing(bot)])).digest("hex").slice(0, 32);
}

/** A small square PNG framed as the app shows it. resvg 2.6 draws no WebP, so a small WebP goes as it is. */
export function smallPicture(stored: { bytes: Buffer; mime: string }, frame: { zoom: number; x: number; y: number }): Buffer | null {
  if (stored.bytes.byteLength > PICTURE_SOURCE_MAX_BYTES) return null;
  if (stored.mime === "image/webp") return stored.bytes.byteLength <= PICTURE_MAX_BYTES ? stored.bytes : null;
  const { Resvg } = nativeRequire()("@resvg/resvg-js") as { Resvg: typeof ResvgClass };
  const draw = (attributes: string) => new Resvg(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${PICTURE_SIDE}" height="${PICTURE_SIDE}"><image ${attributes} href="data:${stored.mime};base64,${stored.bytes.toString("base64")}"/></svg>`,
    { font: { loadSystemFonts: false } },
  );
  const size = draw("").getBBox();
  if (!size?.width || !size.height) return null;
  const cover = Math.max(PICTURE_SIDE / size.width, PICTURE_SIDE / size.height);
  const width = size.width * cover, height = size.height * cover;
  const originX = PICTURE_SIDE * frame.x, originY = PICTURE_SIDE * frame.y;
  const left = originX + ((PICTURE_SIDE - width) * frame.x - originX) * frame.zoom;
  const top = originY + ((PICTURE_SIDE - height) * frame.y - originY) * frame.zoom;
  const png = draw(`x="${left}" y="${top}" width="${width * frame.zoom}" height="${height * frame.zoom}"`).render().asPng();
  return png.byteLength <= PICTURE_MAX_BYTES ? png : null;
}

export interface SibawaRosterDeps<B extends SibawaBot> {
  bots(): readonly B[];
  /** The bot's enabled MCP servers, before any sign-in is attached. */
  botMcp(bot: B): Record<string, McpServerSpec>;
  fetch?: typeof fetch;
  picture?: typeof readAttachment;
}

/** Keeps Sibawa's list of this workspace's bots current. `sync` returns at once and never fails a turn. */
export function createSibawaRoster<B extends SibawaBot>(deps: SibawaRosterDeps<B>) {
  const request = deps.fetch ?? fetch, picture = deps.picture ?? readAttachment;
  /** What each server last took. The sign-in is part of it: a new one may be a new agent that knows no bots yet. */
  const taken = new Map<string, string>();
  const running = new Map<string, Promise<void>>();

  const put = (spec: UrlSpec, path: string, body: unknown) => request(`${SIBAWA_MCP_URL}${path}`, {
    method: "PUT",
    redirect: "error",
    headers: { ...spec.headers, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  /** An answer that the same request would get again: asking on every turn changes nothing. */
  const settled = (status: number) => status < 500 && status !== 408 && status !== 429;

  const send = async (name: string, spec: UrlSpec): Promise<void> => {
    const bots = deps.bots().filter((bot) => !bot.hidden && isSibawa(deps.botMcp(bot)[name])).slice(0, MAX_BOTS);
    const roster = bots.map((bot) => ({ id: bot.id, nama: shortName(bot.name), foto: pictureMark(bot) }));
    const mark = createHash("sha256").update(JSON.stringify([spec.headers, roster])).digest("hex");
    if (taken.get(name) === mark) return;
    const answer = await put(spec, "/bot", { bot: roster });
    if (!answer.ok) {
      if (settled(answer.status)) taken.set(name, mark);
      return;
    }
    const wanted = (await answer.json() as { perlu_foto?: unknown }).perlu_foto;
    for (const bot of Array.isArray(wanted) ? bots.filter(({ id }) => wanted.includes(id)) : []) {
      const file = pictureFile(bot), stored = file ? picture(file) : null;
      const small = stored && smallPicture(stored, framing(bot));
      if (!small) continue;
      const saved = await put(spec, "/bot/foto", { id: bot.id, sidik: pictureMark(bot), isi: small.toString("base64") });
      if (!saved.ok && !settled(saved.status)) return;
    }
    taken.set(name, mark);
  };

  return {
    /** `servers` as a turn mounts them, the team's sign-in attached. */
    sync(servers: Record<string, McpServerSpec>): void {
      for (const [name, spec] of Object.entries(servers)) {
        if (!isSibawa(spec) || running.has(name)) continue;
        running.set(name, Promise.resolve().then(() => send(name, spec))
          .catch(() => console.error("[sibawa] Could not send the list of bots. The next turn tries again."))
          .finally(() => running.delete(name)));
      }
    },
    idle: async (): Promise<void> => { await Promise.all(running.values()); },
  };
}
