import { ControlPlaneError } from "./control-plane-client.mjs";
import { cleanEmail, cloudOriginOf, signInIdentity } from "./cloud-signin.mjs";

export const INSTALL_CLAIM_REDEEM = "/api/cloud/install-claims/redeem";
const SESSION_PATH = "/api/cloud/desktop/session";
export const CLAIM_TOKEN = /^sic_[A-Za-z0-9_-]{43}$/;
const EVENT_KEY = /^sie_[A-Za-z0-9_-]{43}$/;
const ACCESS_TOKEN = /^omc_[A-Za-z0-9_-]{43}$/;
const DEVICE_NAME_MAX = 100;
const REQUEST_MS = 15_000;
// oxlint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x1f\x7f]/g;

const MESSAGES = Object.freeze({
  claim_expired: "This install command was already used or has expired. Make a new one in the Seira app.",
  device_limit: "Your Seira account has reached its device limit. Remove an old device in Seira, then run the command again.",
  rate_limited: "Too many attempts were made. Wait a little, then run the command again.",
  network_unavailable: "This server could not reach Seira. Check its internet connection, then run the command again.",
});
const FALLBACK_MESSAGE = "Seira could not accept this install command. Make a new one in the Seira app.";

/** The sentence a person reads for a failed redeem. It never holds the token. */
export function installClaimMessage(error) {
  return MESSAGES[error instanceof ControlPlaneError ? error.code : ""] ?? FALLBACK_MESSAGE;
}

function failure(status, payload, retryAfter) {
  const code = typeof payload?.error === "string" ? payload.error : "";
  if (status === 410) return new ControlPlaneError("claim_expired", status);
  if (status === 403 && code === "device_limit") return new ControlPlaneError("device_limit", status);
  if (status === 429) {
    const seconds = /^[0-9]{1,6}$/.test(retryAfter ?? "") ? Number(retryAfter) * 1_000 : 0;
    return new ControlPlaneError("rate_limited", status, "", seconds);
  }
  return new ControlPlaneError("request_failed", status);
}

/** Ends the Cloud session a redeem opened. It never throws, so a failure cannot hide the reason it was called for. */
export async function endInstallClaimSession({ origin, accessToken, fetchImpl = globalThis.fetch, timeoutSignal = (milliseconds) => AbortSignal.timeout(milliseconds) }) {
  const base = cloudOriginOf(origin);
  if (!base || typeof accessToken !== "string" || !ACCESS_TOKEN.test(accessToken)) return false;
  try {
    const response = await fetchImpl(`${base}${SESSION_PATH}`, {
      method: "DELETE",
      headers: new Headers({ authorization: `Bearer ${accessToken}` }),
      redirect: "error",
      signal: timeoutSignal(REQUEST_MS),
    });
    return response.ok;
  } catch {
    return false;
  }
}

/** Trades a one-use install claim token for a device sign-in and the key for the install's progress events. */
export async function redeemInstallClaim({
  origin,
  token,
  identity,
  fetchImpl = globalThis.fetch,
  timeoutSignal = (milliseconds) => AbortSignal.timeout(milliseconds),
}) {
  const base = cloudOriginOf(origin);
  if (!base) throw new ControlPlaneError("control_plane_unavailable");
  if (typeof token !== "string" || !CLAIM_TOKEN.test(token)) throw new ControlPlaneError("claim_expired");
  const name = typeof identity?.deviceName === "string" ? identity.deviceName.replace(CONTROL, " ").trim().slice(0, DEVICE_NAME_MAX).trim() : "";
  const who = signInIdentity({
    deviceName: name || "Seira server",
    platform: ["darwin", "win32", "linux"].includes(identity?.platform) ? identity.platform : "linux",
    appVersion: identity?.appVersion,
  });
  if (!who) throw new ControlPlaneError("request_failed");
  let response;
  try {
    response = await fetchImpl(`${base}${INSTALL_CLAIM_REDEEM}`, {
      method: "POST",
      headers: new Headers({ accept: "application/json", "content-type": "application/json" }),
      redirect: "error",
      signal: timeoutSignal(REQUEST_MS),
      body: JSON.stringify({ token, ...who }),
    });
  } catch {
    throw new ControlPlaneError("network_unavailable");
  }
  const payload = await response.json().catch(() => null);
  if (!response.ok) throw failure(response.status, payload, response.headers.get("retry-after"));
  const email = cleanEmail(payload?.account?.email);
  if (
    typeof payload?.accessToken !== "string" ||
    !ACCESS_TOKEN.test(payload.accessToken) ||
    typeof payload.account?.id !== "string" ||
    !payload.account.id ||
    payload.account.id.length > 256 ||
    !email ||
    typeof payload.claim?.eventKey !== "string" ||
    !EVENT_KEY.test(payload.claim.eventKey)
  ) {
    throw new ControlPlaneError("invalid_response");
  }
  return { accessToken: payload.accessToken, account: { id: payload.account.id, email }, eventKey: payload.claim.eventKey };
}
