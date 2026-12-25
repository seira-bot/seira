// What a saved server says about itself before a copy of sign-ins goes to it: whether it takes one from this sign-in,
// which bots have a browser that keeps sign-ins, which bots share it, and whether every bot runs in a box. Nothing about
// this computer goes along: the question to the copy route names no bot and no site, so a server that takes copies
// answers 400, and says there that it compares what the person saw right before it writes, and that it takes a copy into
// the bots' new browser.
//
// Security: every word here is the server's, and it may run anyone's code. Only these fields pass, names as short plain
// text, and no answer or list is read past a limit.
import { serverRequests } from "./own-home-main.mjs";
import { badCertificate, readAnswer } from "./site-copy-sender.mjs";

const TIMEOUT_MS = 30_000;
/** Twice what one workspace holds (MAX_WORKSPACE_BOTS in server/index.ts). */
export const MAX_BOTS = 200;
/** The list holds each thread of each bot, about 400 bytes a thread. The other answers get the sender's limit. */
const BOTS_MAX_BYTES = 8 * 1024 * 1024;
const NAME_MAX = 80;
const ID = /^[\w.-]{1,128}$/;
/** What draws nothing, or turns the words after it around. A real emoji keeps its joiners and variation selectors. */
const UNSEEN = new RegExp("(\\p{RGI_Emoji})|[\\p{Cc}\\p{Zl}\\p{Zp}\\p{Bidi_Control}\\p{Default_Ignorable_Code_Point}\\u2800]", "gv");
const SEEN = /[^\p{C}\p{M}\p{Z}]/u;

const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const records = (value) => (Array.isArray(value) ? value.filter(record) : []);
const problem = (name) => ({ ok: false, problem: name });
/** Cut before the filter too, which takes a second for a name of a megabyte. */
const plain = (words) => (typeof words === "string" ? [...words.slice(0, 4 * NAME_MAX).replace(UNSEEN, "$1").trim()].slice(0, NAME_MAX).join("") : "");
/** A name as one short line that can be seen: `name`, else `otherwise`. */
export const plainName = (name, otherwise) => [name, otherwise].map(plain).find((words) => SEEN.test(words)) ?? "?";
const named = ({ id, name }) => ({ id: String(id), name: plainName(name, String(id)) });

/** The bots a copy can go to, each with every bot that uses the same browser: a copy reaches all of them. */
function botsOf(config, bots) {
  const profiles = new Map(records(config.browserProfiles).map((profile) => [profile.id, profile]));
  // A profile that was removed leaves a bot in a browser of its own.
  const browserOf = (bot) => (profiles.has(bot.browserProfile) ? bot.browserProfile : null);
  const personsChrome = (bot) => config.browserEngine.myChrome === true && profiles.get(bot.browserProfile)?.browser === "chrome";
  const users = new Map([...Map.groupBy(bots, browserOf)].map(([browser, sharing]) => [browser, sharing.map(named)]));
  return bots
    .filter((bot) => typeof bot.id === "string" && ID.test(bot.id) && bot.browser !== false && !bot.hidden && !bot.movedTo && bot.browserProfile !== "guest" && !personsChrome(bot))
    .map((bot) => {
      const browser = browserOf(bot);
      return { ...named(bot), browser, shared: browser === null ? [named(bot)] : users.get(browser) };
    });
}

/**
 * `{ ok: true, id, boxed, bots, leftOut }`: the server's identity, whether every bot runs in a box, the bots a copy can go
 * to, and whether it has others. Or `{ ok: false, problem }`, the reason why no copy can go there now.
 */
export async function readCopyServer(origin, fetchImpl) {
  const server = serverRequests({ origin }, fetchImpl);
  const ask = async (method, route, { body, max } = {}) => {
    const response = await server.request(method, route, { timeoutMs: TIMEOUT_MS, ...(body ? { headers: { "content-type": "application/json" }, body } : {}) });
    return { status: response.status, body: await readAnswer(response, max) };
  };
  let session, takes, config, listed;
  try {
    session = await ask("GET", "/api/auth/session");
    if (session.body?.own === true) {
      [takes, config, listed] = await Promise.all([ask("POST", "/api/browser-sites/copy/ticket", { body: "{}" }), ask("GET", "/api/config"), ask("GET", "/api/bots?messages=0", { max: BOTS_MAX_BYTES })]);
    }
  } catch (error) {
    return problem(badCertificate(error) ? "certificate" : "unreachable");
  }
  if (session.status === 401 || session.status === 403) return problem("signedOut");
  if (session.body?.kind !== "session" || typeof session.body.environmentId !== "string") return problem("badAnswer");
  if (!takes) return problem("notOwner");
  if (takes.status === 404) return problem("oldServer");
  if (takes.status === 403) return problem("httpsUnseen");
  if (takes.status === 400 && takes.body?.comparesSeen !== true) return problem("oldServer");
  if (takes.status !== 400 || !record(config.body) || listed.body === null) return problem("badAnswer");
  const engine = config.body.browserEngine;
  // A server that does not say so refuses the ticket, after the person has chosen the sites here.
  if (config.body.features?.browser === true && engine?.engine === "chrome" && takes.body.copiesToNewBrowser !== true) return problem("newBrowser");
  if (config.body.features?.browser !== true || engine?.kind !== "engine") return problem("browserOff");
  const all = records(listed.body?.bots);
  if (!listed.body || all.length > MAX_BOTS) return problem("longList");
  const bots = botsOf(config.body, all);
  if (!bots.length) return problem("noBot");
  return { ok: true, id: session.body.environmentId, boxed: config.body.botsBoxed === true, bots, leftOut: all.filter((bot) => !bot.hidden && !bot.movedTo).length > bots.length };
}
