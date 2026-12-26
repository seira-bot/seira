// A server connected by hand, before the window goes there: the window goes only to a server that answers; one that
// doesn't (its name no longer resolves, nothing listens) is the person's choice: try again, remove it, or stay.

import os from "node:os";

import localOrigin from "./local-origin.cjs";
import nativeText from "./native-text.cjs";
import { handSaved } from "./own-home-main.mjs";
import { sentWireName } from "./phone-wire-names.mjs";
import { CONNECT_PROBLEM_KEYS, failureKind, tailnetCause } from "./server-probe.mjs";
import { bareAddress, isTailnetHost, onTailnet } from "./tailnet.mjs";
import { magicDnsEnabled } from "./tailscale-check.mjs";

/** How long a server has to answer before it counts as not answering. */
export const SERVER_LOOK_MS = 3_000;

/** How long Tailscale has to say whether MagicDNS is on before the dialog opens without it. */
export const TAILSCALE_LOOK_MS = 2_000;

/** Null when something answers at `origin` (any HTTP status but a 5xx from a proxy in front of a stopped app); otherwise how it failed. */
async function lookFailure(origin, fetchImpl, timeoutMs = SERVER_LOOK_MS) {
  try {
    const response = await fetchImpl(`${origin}${sentWireName("environmentPath")}`, {
      cache: "no-store", redirect: "manual", credentials: "omit", signal: AbortSignal.timeout(timeoutMs), headers: { accept: "application/json" },
    });
    return response.status < 500 ? null : "serverError";
  } catch (error) {
    return failureKind(error);
  }
}

export const serverAnswers = async (origin, fetchImpl, timeoutMs) => (await lookFailure(origin, fetchImpl, timeoutMs)) === null;

/** `ask()`, or null when it fails or takes longer than `ms`. */
async function within(ms, ask) {
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(resolve, ms, null); });
  try {
    return await Promise.race([Promise.resolve().then(ask).catch(() => null), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Failures that came back from a machine, so this computer had a way there. */
const REACHED = new Set(["refused", "certificate", "serverError"]);

/** Why `origin` may not answer. For a tailnet address, a cause is stated as fact only when the Connect sheet's own check confirms it. */
async function notAnsweringDetail(origin, kind, { t, tailnet, magicDns, tailscaleTimeoutMs }) {
  const { host, hostname } = new URL(origin);
  if (!isTailnetHost(bareAddress(hostname))) return t("native.server.notAnsweringDetail", { host });
  const problem = await tailnetCause({ hostname, kind, tailnet, magicDns: () => within(tailscaleTimeoutMs, magicDns) }).catch(() => null);
  if (problem === "magicDnsOff" || (problem === "tailscaleOff" && !REACHED.has(kind))) {
    return `${t(CONNECT_PROBLEM_KEYS[problem], { host })} ${t("native.server.beforeRemoving")}`;
  }
  return t(problem === null || problem === "tailscaleOff" ? "native.server.notAnsweringTailscaleMaybe" : "native.server.notAnsweringOnTailnet", { host });
}

/**
 * True when the window may go to `entry` now: at once when its page opens from what this device kept (`opens`). A server that doesn't answer asks the person, in one dialog: Try again
 * (looks once more), Remove from list (`forget(entry.id)`, then false), or Cancel (false: the window stays where it is).
 * @param {{ id: string, name: string, origin: string }} entry
 * `tailnet` and `magicDns` say how this computer's Tailscale is, for a saved tailnet address (tailnetCause).
 * @param {{ fetch: typeof fetch, dialog: { showMessageBox(options: object): Promise<{ response: number }> }, forget: (id: string) => unknown, opens?: (origin: string) => boolean, timeoutMs?: number, tailnet?: () => boolean, magicDns?: () => Promise<boolean | null>, tailscaleTimeoutMs?: number }} deps
 */
export async function serverOpens(entry, { fetch: fetchImpl, dialog, forget, opens = () => false, timeoutMs = SERVER_LOOK_MS, t = nativeText.englishText.t,
  tailnet = () => onTailnet(os.networkInterfaces()), magicDns = () => magicDnsEnabled(), tailscaleTimeoutMs = TAILSCALE_LOOK_MS }) {
  if (opens(entry.origin)) return true;
  for (;;) {
    const failure = await lookFailure(entry.origin, fetchImpl, timeoutMs);
    if (failure === null) return true;
    const detail = await notAnsweringDetail(entry.origin, failure, { t, tailnet, magicDns, tailscaleTimeoutMs });
    const { response } = await dialog.showMessageBox({
      type: "warning", buttons: [t("cloudHome.tryAgain"), t("rail.remove"), t("native.common.cancel")], defaultId: 0, cancelId: 2,
      message: t("native.server.notAnswering", { name: entry.name }),
      detail,
    });
    if (response === 1) { await forget(entry.id); return false; }
    if (response !== 0) return false;
  }
}

/**
 * The window's way back to a server this computer's bots moved to: opens it again as the Server menu does, without that
 * menu's dialog, because this is the app putting itself right and the screen it lands on has Try again. False when the
 * server isn't saved here any more, nothing answers at it, or `still()` says a newer `show()` took over.
 * @param {{ origin: string | null }} place
 * @param {{ saved(): Array<{ id: string, origin: string }>, fetch: typeof fetch, still?(): boolean, opened(entry: object): unknown }} deps
 */
export async function reopenSavedServer({ origin }, { saved, fetch: fetchImpl, still = () => true, opened }) {
  const entry = origin ? saved().find((candidate) => candidate.origin === origin) ?? null : null;
  if (!entry) return false;
  if (!(await serverAnswers(entry.origin, fetchImpl))) return false;
  if (!saved().some((candidate) => candidate.id === entry.id)) return false;
  if (!still()) return false;
  return Boolean(await opened(entry));
}

/**
 * What the page of a server connected by hand may ask about its own kept files (src/lib/app-files.ts). Its address comes from
 * the sender and never from what the page says, and a Cloud is not one of them; `workspaceOnly` lets only the main window's own page through.
 * `justLeft`: see just-left.mjs. The page says what its server answered about the session, and asks whether the window just went back to it.
 * @param {{ ipcMain: Electron.IpcMain, workspaceOnly: (handler: Function) => Function, saved: () => object[], copies: () => { opensAlone(origin: string, ready: boolean): void, justLeft: { answered(origin: string, person: boolean): void, cameBack(origin: string): boolean } } }} deps
 */
export function installAppFiles({ ipcMain, workspaceOnly, saved, copies }) {
  const own = (event) => { const origin = localOrigin.senderOrigin(event); return saved().some((entry) => handSaved(entry) && entry.origin === origin) ? origin : null; };
  // A server added at an address where this computer's own server now answers (a tunnel that is not open) is not that server.
  const allowed = (event) => own(event) !== null && !localOrigin.isLocalSender(event);
  ipcMain.handle("app-files:allowed", workspaceOnly(allowed));
  ipcMain.handle("app-files:ready", workspaceOnly((event, ready) => { const origin = own(event); if (origin) copies().opensAlone(origin, ready === true && allowed(event)); }));
  ipcMain.handle("app-files:answered", workspaceOnly((event, person) => { const origin = own(event); if (origin) copies().justLeft.answered(origin, person === true && allowed(event)); }));
  ipcMain.handle("app-files:came-back", workspaceOnly((event) => allowed(event) && copies().justLeft.cameBack(own(event))));
}

/**
 * The page of `entry` did not load, although it said that it opens without its server (what it kept is gone). True when that
 * is so: then the person is asked as before, and `load` or `leave` follows the answer.
 * @param {{ id: string, name: string, origin: string }} entry
 */
export function keptPageFailed(entry, { copies, ask, load, leave, active }) {
  if (!handSaved(entry) || !copies.opens(entry.origin)) return false;
  copies.opensAlone(entry.origin, false);
  void ask(entry).then((opens) => { if (active() === entry.id) return opens ? load() : leave(); });
  return true;
}
