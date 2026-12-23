// Estates this server serves itself, at <its own address>/e/<id>/, on the tailnet or on the person's own domain.
//
// Security: the page is free HTML on the app's own host, so
// - every answer carries a CSP `sandbox` without allow-same-origin: the page's origin is opaque, also when it is opened
//   on its own, so it has no cookies, no storage, no service worker and no readable answer from the server's API;
// - the rest of that policy lets it load only its own files from this host, and no answer allows a cross-origin read, so
//   one Estate cannot read another;
// - the id (160 random bits) is the whole of a link's authority. An Estate is served only at the address it was published
//   for, so a server that moves from the tailnet to a public domain opens nothing by itself;
// - an Estate that is taken down and one that never existed get the same answer.
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { open, rm } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join } from "node:path";
import { pipeline } from "node:stream";

import { inTailscaleRange, isTailnetHost } from "../../electron/tailnet.mjs";
import { folderPageCsp } from "../../shared/app-frame/csp.ts";
import type { OwnEstateAudience } from "../../shared/estate-access.ts";
import { PAGE_FILE_TYPES, PAGE_ID, PAGE_MAX_BYTES, PAGE_MAX_FILES } from "../../shared/published-page.ts";
import { writeFileAtomic } from "../atomic.ts";
import { ensurePrivateDir } from "../data-dir.ts";
import { pageFilePath } from "../page-files.ts";
import { isLoopbackHost, requestSource } from "../request-auth.ts";
import type { PageFile } from "./bundle.ts";
import { SELF_HOSTED_MESSAGE, type PagesClient, type PagesFailure } from "./client.ts";
import type { EstateTargetChoice } from "./estate-target.ts";
import type { PublishedPageRecord } from "./store.ts";

const PREFIX = "/e/";
export const MAX_OWN_ESTATES = 200;
const OWN_ID = /^[0-9a-f]{40}$/, OWN_FILE = /^([0-9a-f]{40})\.estate$/;
const MAX_INDEX_BYTES = 256 * 1024;

export interface OwnEstatesAddress { origin: string; audience: OwnEstateAudience }

/** SEIRA_OWN_ESTATES_URL, which `seira serve --estates` sets: https, or http at a tailnet address, and nothing after
 * the host. Anything else is off. */
export function ownEstatesAddress(env: NodeJS.ProcessEnv): OwnEstatesAddress | null {
  let url: URL;
  try { url = new URL(env.SEIRA_OWN_ESTATES_URL?.trim() ?? ""); } catch { return null; }
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash || isLoopbackHost(url.host)) return null;
  const tailnet = isTailnetHost(url.hostname.replace(/^\[|\]$/g, ""));
  if (url.protocol !== "https:" && !(url.protocol === "http:" && tailnet)) return null;
  return { origin: url.origin, audience: tailnet ? "tailnet" : "link" };
}

export const AUDIENCE_WORDS: Record<OwnEstateAudience, string> = { tailnet: "Anyone on your tailnet who has the link", link: "Anyone with the link" };

const HEADERS = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
  "x-robots-tag": "noindex",
} as const;
const REFUSED = { ...HEADERS, "content-security-policy": "sandbox; default-src 'none'; frame-ancestors 'none'", "content-type": "text/plain; charset=utf-8" } as const;

function refuse(req: IncomingMessage, res: ServerResponse, status: 404 | 405): void {
  const text = status === 404 ? "Not found." : "Read only.";
  res.writeHead(status, { ...REFUSED, ...(status === 405 ? { allow: "GET, HEAD" } : {}), "content-length": String(text.length) });
  res.end(req.method === "HEAD" ? undefined : text);
}

/** One file an Estate: a 4-byte length, the index (path to offset and size) as JSON, then the bytes. One rename replaces
 * it whole, and a request's path is only ever a key of the index, never a path on disk. */
type Index = Record<string, [start: number, size: number]>;

function pack(files: readonly PageFile[]): Buffer {
  let at = 0;
  const index = Buffer.from(JSON.stringify(Object.fromEntries(files.map((file) => {
    const entry: [number, number] = [at, file.data.byteLength];
    at += file.data.byteLength;
    return [file.path, entry];
  }))));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(index.byteLength);
  return Buffer.concat([length, index, ...files.map((file) => file.data)]);
}

const fail = (reason: PagesFailure["reason"], message: string): PagesFailure => ({ ok: false, reason, message });
const GONE = "That page no longer exists.";
const UNSAVED = "This server couldn't save the page. Check its free disk space, then try again.";

export function createOwnEstates(options: { dir: string; address: OwnEstatesAddress | null; target?: Pick<EstateTargetChoice, "current" | "linksWork">; records: { get(id: string): PublishedPageRecord | null; list(): readonly PublishedPageRecord[] } }) {
  const { address, records } = options;
  const fileOf = (id: string) => join(options.dir, `${id}.estate`);
  const urlOf = (id: string) => `${address?.origin}${PREFIX}${id}/`;
  const servable = (record: PublishedPageRecord | null) => address !== null && record?.audience === address.audience && record.url === urlOf(record.pageId);

  /** A tailnet Estate answers only a peer on the tailnet, and never Tailscale Funnel. */
  const reaches = (req: IncomingMessage) => req.headers.host?.trim().toLowerCase() === new URL(address!.origin).host &&
    (address!.audience === "link" || (req.headers["tailscale-funnel-request"] === undefined && inTailscaleRange(requestSource(req))));

  async function send(req: IncomingMessage, res: ServerResponse, id: string, rest: string | null): Promise<void> {
    if (!reaches(req) || !PAGE_ID.test(id) || !servable(records.get(id)) || req.headers["service-worker"] !== undefined) return refuse(req, res, 404);
    const handle = await open(fileOf(id), "r").catch(() => null);
    if (!handle) return refuse(req, res, 404);
    let streaming = false;
    try {
      const csp = { "content-security-policy": `sandbox allow-scripts allow-forms; ${folderPageCsp(urlOf(id))}; frame-ancestors 'none'` };
      if (rest === null) {
        res.writeHead(302, { ...HEADERS, ...csp, location: `${PREFIX}${id}/`, "content-length": "0" });
        res.end();
        return;
      }
      const length = (await handle.read(Buffer.alloc(4), 0, 4, 0)).buffer.readUInt32BE();
      if (length > MAX_INDEX_BYTES) throw new Error("the index is too long");
      const index = JSON.parse((await handle.read(Buffer.alloc(length), 0, length, 4)).buffer.toString("utf8")) as Index;
      const file = pageFilePath(rest);
      const entry = file !== null && Object.hasOwn(index, file) ? index[file]! : null;
      if (!file || !entry) return refuse(req, res, 404);
      const [offset, size] = entry, start = 4 + length + offset;
      res.writeHead(200, { ...HEADERS, ...csp, "content-type": PAGE_FILE_TYPES[extname(file).slice(1).toLowerCase()] ?? "application/octet-stream", "content-length": String(size) });
      if (req.method === "HEAD" || size === 0) return void res.end();
      streaming = true;
      pipeline(handle.createReadStream({ start, end: start + size - 1 }), res, () => {});
    } finally {
      if (!streaming) await handle.close().catch(() => {});
    }
  }

  const client: PagesClient = {
    async publish(input, call = {}) {
      if (!address) return fail("unavailable", SELF_HOSTED_MESSAGE);
      if (input.access && input.access !== "link") return fail("refused", "This server can't limit an Estate to chosen people, so nothing was published.");
      if (input.files.length > PAGE_MAX_FILES) return fail("refused", `A page can have at most ${PAGE_MAX_FILES} files.`);
      if (input.files.reduce((sum, file) => sum + file.data.byteLength, 0) > PAGE_MAX_BYTES) return fail("refused", `A page can be at most ${PAGE_MAX_BYTES} bytes.`);
      if (input.pageId && (!records.get(input.pageId) || !existsSync(fileOf(input.pageId)))) return fail("gone", GONE);
      const own = records.list().filter((record) => record.audience);
      if (!input.pageId && own.length >= MAX_OWN_ESTATES) return fail("refused", `This server already holds ${MAX_OWN_ESTATES} Estates, the most it can. Take one down first.`);
      const body = pack(input.files);
      if (body.readUInt32BE() > MAX_INDEX_BYTES) return fail("refused", "The page's file names are too long.");
      call.assertActive?.();
      if (call.signal?.aborted) return fail("unavailable", "The request ended before the page was published.");
      const pageId = input.pageId ?? randomBytes(20).toString("hex"), url = urlOf(pageId);
      input.beforeUpload({ pageId, url, audience: address.audience });
      try {
        ensurePrivateDir(options.dir);
        writeFileAtomic(fileOf(pageId), body, { mode: 0o600 });
      } catch (error) {
        console.error("estates: could not save an Estate", (error as NodeJS.ErrnoException).code ?? "");
        return fail("unavailable", UNSAVED);
      }
      return { ok: true, pageId, url, usage: { pages: own.length + (input.pageId ? 0 : 1), limit: MAX_OWN_ESTATES }, badge: false, access: "link", audience: address.audience };
    },
    async unpublish(pageId) {
      if (!PAGE_ID.test(pageId)) return fail("gone", GONE);
      try {
        await rm(fileOf(pageId));
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ENOENT" ? fail("gone", GONE) : fail("unavailable", "This server couldn't delete the page. Try again.");
      }
      return { ok: true, pageId, usage: null };
    },
  };

  return {
    client,
    /** Whether a page at a Seira link is out of this server's reach while it serves its own. */
    get on(): boolean { return address !== null && options.target?.linksWork() !== true; },
    /** A new page while new Estates go on this server, or one that it holds: never a page at a Seira link. */
    takes(pageId: string | undefined): boolean {
      const record = pageId ? records.get(pageId) : null;
      if (record) return record.audience !== undefined;
      return address !== null && (pageId !== undefined || !options.target || options.target.current() === "server");
    },
    /** One that this server holds, or an id only it gives out: what it can take down. */
    holds(pageId: string): boolean {
      const record = records.get(pageId);
      return record ? record.audience !== undefined : address !== null && OWN_ID.test(pageId);
    },
    /** Deletes the files no Estate's record names, left by a restore or a crash. Only when every record could be read. */
    sweep(): void {
      let names: string[];
      try { names = readdirSync(options.dir); } catch { return; }
      for (const name of names) {
        const id = OWN_FILE.exec(name)?.[1];
        if (!id || records.get(id)?.audience) continue;
        try { rmSync(join(options.dir, name)); } catch (error) { console.error("estates: could not delete a leftover file", (error as NodeJS.ErrnoException).code ?? ""); }
      }
    },
    /** Whether the Estate opens at its link now. */
    serves: (record: PublishedPageRecord): boolean => servable(record) && existsSync(fileOf(record.pageId)),
    /** True when the request was for this route, which exists only while this server serves its own Estates. */
    serve(req: IncomingMessage, res: ServerResponse, path: string): boolean {
      if (!address || (path !== PREFIX.slice(0, -1) && !path.startsWith(PREFIX))) return false;
      if (req.method !== "GET" && req.method !== "HEAD") {
        refuse(req, res, 405);
        return true;
      }
      const [id = "", ...rest] = path.slice(PREFIX.length).split("/");
      void send(req, res, id, rest.length ? rest.join("/") : null).catch(() => (res.headersSent ? res.destroy() : refuse(req, res, 404)));
      return true;
    },
  };
}
export type OwnEstates = ReturnType<typeof createOwnEstates>;
