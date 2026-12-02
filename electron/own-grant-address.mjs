/** The one form of an address that an own-server grant is bound to: an http or https origin, or null. */
export function canonicalOrigin(value) {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : null;
  } catch { return null; }
}

/** Whether the saved address of `env` is the exact address that `grant` was confirmed for. */
export function grantAddressFits(grant, env) {
  const confirmed = canonicalOrigin(grant?.origin);
  return confirmed !== null && confirmed === canonicalOrigin(env?.origin);
}

/** Whether a server of the person's own is asked about now: `info` to ask, null to stay quiet. A declined record
 * without an address stays a denial for any address; every other own record holds only at its confirmed address. */
export function ownOfferVerdict(kept, info, env) {
  const fits = grantAddressFits(kept, env);
  if (kept?.own === true) {
    if (kept.enabled !== true) return kept.origin === undefined || fits ? null : info;
    return fits && kept.environmentId === info.environmentId ? null : info;
  }
  return kept && kept.environmentId === info.environmentId && kept.sessionId === info.sessionId ? null : info;
}
