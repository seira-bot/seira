/**
 * A Seira server too old for this app does not know the environment path that this app asks for, and refuses it with its own
 * words: `no route` to a caller it knows, or a request to pair or sign in to one it does not. Every supported server answers that path to
 * everyone, so these words there can only come from an older one.
 *
 * Security: this only picks the sentence that a person reads. Nothing is sent to a server, saved or trusted because of it.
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
