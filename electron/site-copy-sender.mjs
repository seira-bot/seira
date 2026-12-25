// Copies signed-in sites from this computer to the person's own server: the desktop app's side.
//
// Security: only the app's own copy window leads here (site-copy-main.mjs), and no HTTP route does, so a page that a
// server shows can't start a copy, list profiles or learn which other sites exist. The cookies are read and sealed in a
// separate process (server/site-copy-sender.worker.ts); this one sees only the sealed text. The server can't tell
// whether its certificate is valid, so the check is here: Chromium's, with no way to go on after an error.
import { randomUUID } from "node:crypto";
import path from "node:path";

import { isLoopbackHost } from "./server-address.mjs";

const ROUTE = "/api/browser-sites/copy";
const ANSWER_MAX_BYTES = 1024 * 1024;
const GONE_TIMEOUT_MS = 5_000;
const RESULT_TIMEOUT_MS = 30_000;
const NAME = /^[\w.-]{1,128}$/;
const CERTIFICATE = /ERR_CERT|CERT_|SELF_SIGNED|UNABLE_TO_VERIFY|ALTNAME|certificate/i;
/** Switches that make Chromium accept a certificate it would refuse. */
const LENIENT_SWITCHES = ["ignore-certificate-errors", "ignore-certificate-errors-spki-list"];

const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const problem = (name, more = {}) => ({ ok: false, problem: name, ...more });

/** What a server can say changed since the person agreed (SiteCopyChange in shared/site-copy-envelope.ts). */
const CHANGES = ["server", "bot", "bots", "box"];
/** An answer of the server that means: it wrote nothing. Null for any other. */
function nothingWritten({ status, body }) {
  if (body?.code === "copy_expired") return problem("expired", { status });
  if (body?.code === "copy_not_received") return problem("notReceived", { status });
  if (body?.code !== "copy_changed") return null;
  const named = CHANGES.filter((what) => Array.isArray(body.changed) && body.changed.includes(what));
  return problem("changed", { status, changed: named.length ? named : ["server"] });
}

/** Whether a request failed because the server's certificate is not valid. */
export const badCertificate = (error) => CERTIFICATE.test(`${error?.message ?? ""} ${error?.cause?.code ?? ""} ${error?.cause?.message ?? ""}`);

/** Whether this app was started so that a bad certificate passes. */
export const acceptsBadCertificates = (commandLine) => LENIENT_SWITCHES.some((name) => commandLine.hasSwitch(name));

export const siteCopyWorkerEntry = (resourcesPath) => path.join(resourcesPath, "server", "site-copy-sender.worker.js");

function httpsOrigin(origin) {
  try {
    const url = new URL(origin);
    return url.protocol === "https:" && url.origin === origin && !isLoopbackHost(url.hostname) ? origin : null;
  } catch {
    return null;
  }
}

function readTarget(target) {
  if (!record(target) || Object.keys(target).length !== 1) return null;
  if (typeof target.bot === "string" && NAME.test(target.bot)) return { bot: target.bot };
  return typeof target.profile === "string" && NAME.test(target.profile) ? { profile: target.profile } : null;
}

/** The answer's JSON object, null for anything else, undefined for more than `max` bytes, which are not read. */
export async function readAnswer(response, max = ANSWER_MAX_BYTES) {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      void reader.cancel().catch(() => {});
      return undefined;
    }
    chunks.push(value);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return record(body) ? body : null;
  } catch {
    return null;
  }
}

/** The process that reads this computer's browsers. It ends with `end`, or by itself when it stops answering. */
function startWorker(fork, entry, timeoutMs) {
  const waiting = new Map();
  let ended = false, markGone;
  const gone = new Promise((resolve) => { markGone = resolve; });
  // Its output goes nowhere, so nothing it prints reaches the app's log.
  const child = fork(entry, [], { stdio: "ignore", serviceName: "Seira site copy" });
  const settleAll = () => { for (const settle of waiting.values()) settle(problem("failed")); };
  const kill = () => { try { child.kill(); } catch { /* already gone */ } };
  child.on("message", (message) => {
    if (record(message)) waiting.get(message.id)?.(message);
  });
  child.once("exit", () => { ended = true; settleAll(); markGone(true); });
  // Electron ignores a kill before the process has spawned.
  child.once("spawn", () => { if (ended && waiting.size === 0) kill(); });
  return {
    ask(what) {
      if (ended) return Promise.resolve(problem("closed"));
      const id = randomUUID();
      return new Promise((resolve) => {
        const timer = setTimeout(() => { ended = true; kill(); settleAll(); }, timeoutMs);
        waiting.set(id, (message) => {
          clearTimeout(timer);
          waiting.delete(id);
          if (message.ok === true) resolve({ ok: true, value: message.value });
          else resolve(problem(typeof message.problem === "string" ? message.problem : "failed", typeof message.message === "string" ? { message: message.message } : {}));
          if (ended && waiting.size === 0) kill();
        });
        try { child.postMessage({ id, ...what }); } catch { settleAll(); }
      });
    },
    /** A read under way finishes first, because it deletes its private copy of the browser's cookie file. */
    end() {
      if (ended) return;
      ended = true;
      if (waiting.size === 0) kill();
    },
    /** True once the process is gone, false when it is still there after GONE_TIMEOUT_MS. */
    async gone() {
      let timer;
      const late = new Promise((resolve) => { timer = setTimeout(resolve, GONE_TIMEOUT_MS, false); });
      try { return await Promise.race([gone, late]); } finally { clearTimeout(timer); }
    },
  };
}

/**
 * @param {{
 *   servers(): Array<{ id: string, origin?: string }>,
 *   fetch: typeof globalThis.fetch,
 *   fork(entry: string, args: string[], options: object): any,
 *   entry: string,
 *   lenient(): boolean,
 *   platform?: NodeJS.Platform,
 *   store?: boolean,
 *   askTimeoutMs?: number,
 *   sendTimeoutMs?: number,
 * }} deps `servers`: the saved servers. `fetch`: the default session's, which holds the person's sign-in to each server.
 * `lenient`: acceptsBadCertificates. `store`: a Mac App Store build, which may not read another app's files.
 */
export function createSiteCopy({ servers, fetch: fetchImpl, fork, entry, lenient, platform = process.platform, store = process.mas === true, askTimeoutMs = 90_000, sendTimeoutMs = 120_000 }) {
  async function post(origin, route, body, timeoutMs = sendTimeoutMs) {
    const response = await fetchImpl(`${origin}${route}`, {
      method: "POST", credentials: "include", cache: "no-store", redirect: "error",
      headers: { "content-type": "application/json", accept: "application/json", origin },
      body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
    });
    return { status: response.status, body: await readAnswer(response) };
  }
  const failure = (error, otherwise) => problem(badCertificate(error) ? "certificate" : otherwise);

  /** What an answer to the sent sign-ins says. A server or a proxy that fails can do so after the browser took the cookies. */
  function ended(answer) {
    const nothing = nothingWritten(answer);
    if (nothing) return nothing;
    if (answer.status !== 200) return problem(answer.status >= 500 || answer.status === 409 ? "unconfirmed" : "refused", { status: answer.status });
    const { imported, skipped } = answer.body ?? {};
    if (![imported?.sites, imported?.cookies, skipped].every((value) => Number.isSafeInteger(value) && value >= 0)) return problem("unconfirmed");
    return { ok: true, sites: imported.sites, cookies: imported.cookies, skipped };
  }

  /**
   * One copy to one saved server: `profiles()`, `sites(profileId)`, then `send({ target, listing, sites, seen })` once.
   * `seen`: the bots that the consent screen named, by id, and whether all run in a box. Every call answers
   * `{ ok: true, ... }` or `{ ok: false, problem }`. `changed` means that the server wrote nothing, because `changed`
   * is not as `seen` says. `unconfirmed` means that the sign-ins were sent and no clear answer came back, so they may be
   * there. Call `close()` when the person leaves.
   */
  function open(serverId) {
    if (store || (platform !== "linux" && platform !== "darwin")) return problem("platform");
    const saved = servers().find((server) => server.id === serverId)?.origin;
    if (!saved) return problem("unknownServer");
    const origin = httpsOrigin(saved);
    if (!origin) return problem("notHttps");
    if (lenient()) return problem("certificate");
    const worker = startWorker(fork, entry, askTimeoutMs);
    let sent = false, closed = false;

    async function send({ target: wanted, listing, sites: chosen, seen }) {
      const target = readTarget(wanted);
      const sites = Array.isArray(chosen) ? [...new Set(chosen)] : [];
      if (!target || typeof listing !== "string" || sites.length === 0 || !sites.every((site) => typeof site === "string") || !Array.isArray(seen?.bots) || typeof seen.boxed !== "boolean") return problem("shape");
      // Before the first request, so the server never hears the name of a site that will not be copied.
      const checked = await worker.ask({ ask: "check", listing, sites });
      if (!checked.ok) return checked;
      if (closed) return problem("closed");
      let ticket;
      try { ticket = await post(origin, `${ROUTE}/ticket`, { ...target, sites, seen: { bots: seen.bots, boxed: seen.boxed } }); }
      catch (error) { return failure(error, "unreachable"); }
      if (ticket.status !== 200) return nothingWritten(ticket) ?? problem("refused", { status: ticket.status });
      const { ticket: id, publicKey, session } = ticket.body ?? {};
      if (![id, publicKey, session].every((value) => typeof value === "string" && value.length > 0 && value.length <= 512)) return problem("badAnswer");
      // Security: a server that ignores `seen` would write whatever changed, so no sign-in is read for it.
      if (ticket.body?.comparesSeen !== true) return problem("oldServer");
      // Bound to this side's own record of the address, the target and the sites, never to what the server echoes.
      const sealed = await worker.ask({ ask: "seal", input: { listing, publicKey, binding: { ticket: id, session, target, origin, sites } } });
      worker.end();
      if (!sealed.ok) return sealed;
      if (!await worker.gone()) return problem("failed");
      if (closed) return problem("closed");
      const { encapsulatedKey, ciphertext, skipped } = sealed.value;
      let end;
      try { end = ended(await post(origin, ROUTE, { ...target, ticket: id, encapsulatedKey, ciphertext })); }
      catch (error) { end = failure(error, "unconfirmed"); }
      if (end.problem === "unconfirmed") {
        // The server keeps how the ticket ended. If the sign-ins never came, this ends the ticket, so they can't come later.
        const asked = await post(origin, ROUTE, { ...target, ticket: id, ask: "result" }, RESULT_TIMEOUT_MS).then(ended, () => null);
        if (asked?.ok || ["expired", "notReceived", "changed"].includes(asked?.problem)) end = asked;
      }
      return end.ok ? { ...end, skipped: skipped + end.skipped } : end;
    }

    return {
      ok: true,
      origin,
      profiles: () => worker.ask({ ask: "profiles" }),
      sites: (profileId) => worker.ask({ ask: "sites", profileId }),
      async send(input) {
        if (sent || closed) return problem("closed");
        sent = true;
        try { return await send(input); } finally { worker.end(); }
      },
      /** Nothing is sent after this, unless the sign-ins are on their way already. */
      close() { closed = true; worker.end(); },
    };
  }
  return { open };
}
