import { PHONE_WIRE_NAMES, sentWireName } from "./phone-wire-names.mjs";

/**
 * A Seira server too old for this app does not know the environment path that this app asks for, and refuses it with its own
 * words: `no route` to a caller it knows, or a request to pair or sign in to one it does not. Every supported server answers that path to
 * everyone, so these words there can only come from an older one.
 *
 * Security: a match only stops the attempt and picks the sentence that a person reads. Nothing is sent to a server, saved or
 * trusted because of it.
 */
const OLD_REFUSALS = [
  /^no route: GET \/\.well-known\/seira\/environment$/,
  /^(?:unauthorized|forbidden): .{1,120}\bpair this device (?:again|to use the server remotely)\b/,
  // At an address on this computer, such as an SSH tunnel: from the app, and from a command at a shared server.
  /^unauthorized: this browser is not signed in\. /,
  /^forbidden: on this shared server a local request without a session /,
];

/** Whether `status` and the `error` of a JSON answer at the environment path are an older Seira server's refusal. */
export function isOldServerRefusal(status, error) {
  return (status === 401 || status === 403 || status === 404) && typeof error === "string" && error.length <= 300 && OLD_REFUSALS.some((refusal) => refusal.test(error));
}

/**
 * What is wrong with the answer of `/api/health`: null for a supported Seira server. `tooOld` only picks the sentence that a
 * person reads, so a caller refuses such a server like any other program.
 * @param {unknown} health
 * @returns {null | "tooOld" | "notSeira"}
 */
export function healthProblem(health) {
  const app = /** @type {{ app?: unknown } | null | undefined} */ (health)?.app;
  if (app === sentWireName("healthApp")) return null;
  return app === PHONE_WIRE_NAMES.healthApp.legacy ? "tooOld" : "notSeira";
}

export const SERVER_TOO_OLD = "The configured Seira server is too old for this program";

export const UPDATE_SERVER = "Update this server to enable computer sharing";

/**
 * What to throw when a server refused its public descriptor (`error`) but answered who `auth` is: a 401 or 403 there comes from a
 * server too old to have the path, so a session it knows needs no new pairing, and any other caller has to connect first.
 */
export function descriptorRefusal(auth, error) {
  if (error?.status !== 401 && error?.status !== 403) return error;
  return auth?.kind === "session" ? new Error(UPDATE_SERVER) : Object.assign(error, { problem: "connect-first" });
}
