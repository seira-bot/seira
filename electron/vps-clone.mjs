// The new server of a clone, installed over SSH (main process only). vps-install.mjs does the install; this holds the
// two things that differ: the old server is asked first whether it can be cloned, and the new server's one-time code
// goes to the old one, which then waits for the person in a browser. This app never opens the new server.
// Security: the old server gets the new one's address and code, and nothing of the SSH sign-in.
import { randomBytes } from "node:crypto";

import { handSaved } from "./own-home-main.mjs";
import { allowedServerOrigin } from "./server-address.mjs";

const PATH = "/api/clone";
/** The old server asks the new one first, for up to 20 seconds, and the new one lets its own work end. */
const ASK_MS = 40_000, RESERVE_MS = 4 * 60_000;

const words = (value) => (typeof value === "string" ? value.replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim().slice(0, 300) : "") || null;

/** @param {{ fetch: typeof fetch, environments(): any[] } | null} deps `fetch` carries this app's own sign-ins. */
export function createCloneStart(deps) {
  const places = () => (deps?.environments() ?? []).filter((entry) => handSaved(entry) && allowedServerOrigin(entry.origin));

  /** The old server's answer, or null when none came. */
  async function ask(origin, path, ms, body) {
    try {
      const response = await deps.fetch(`${origin}${path}`, { method: body ? "POST" : "GET", credentials: "include", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(ms),
        headers: { origin, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: response.status, body: await response.json().catch(() => null) };
    } catch { return null; }
  }
  const waitsFor = (answer, address) => answer?.status === 200 && answer.body?.clone?.state === "reserved" && answer.body.clone.address === address;

  return {
    /** The servers that the person connected this app to by hand, for the choice in the form. */
    places: () => places().map(({ id, name, origin }) => ({ id, name: String(name || new URL(origin).host), origin })),

    /** One attempt to give the old server `id` a new one. */
    of(id) {
      const origin = places().find((entry) => entry.id === id)?.origin ?? null;
      return {
        attempt: randomBytes(16).toString("hex"),
        /** Why the old server can't be cloned now, or null. */
        async refusal() {
          if (!origin) return "clone.unknown";
          const answer = await ask(origin, PATH, ASK_MS);
          if (!answer || answer.status >= 500) return "clone.silent";
          if (answer.status === 401 || answer.status === 403) return "clone.signedOut";
          if (answer.status !== 200 || !answer.body || !("clone" in answer.body)) return "clone.unsupported";
          const state = answer.body.clone?.state ?? null;
          return state === null || state === "cancelled" || state === "resumed" ? null : "clone.busy";
        },
        /** Hands the new server to the old one. Nothing stops there until the person says so with their passkey. */
        async reserve(link) {
          const url = new URL(link), code = new URLSearchParams(url.hash.slice(1)).get("code") ?? "";
          const answer = await ask(origin, `${PATH}/reserve`, RESERVE_MS, { address: url.origin, code });
          if (waitsFor(answer, url.origin) || (!answer && waitsFor(await ask(origin, PATH, ASK_MS), url.origin))) return { outcome: "connected", said: { address: url.origin } };
          return { outcome: "problem", said: { reason: "clone.refused", address: url.origin, sentence: words(answer?.body?.error) } };
        },
      };
    },
  };
}
