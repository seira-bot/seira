import { useEffect, useState } from "react";

import { isOwnerOrAdmin, readSessionState } from "./session";

const RETRY_MS = 10_000;
let known: boolean | null = null;
let looking = false;
let retry: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<(allowed: boolean) => void>();

function lookUp(): void {
  retry = null;
  if (known !== null || looking || !listeners.size) return;
  // A paired desktop reaches the host through its companion, which does not serve the session route; the host already
  // treats that device as its owner, so owner controls such as New bot stay shown.
  if (typeof window !== "undefined" && window.ogb?.remoteClient?.active === true) {
    known = true;
    for (const listener of listeners) listener(true);
    return;
  }
  looking = true;
  void readSessionState()
    .then((state) => state.kind === "unreachable" ? null : isOwnerOrAdmin(state), () => null)
    .then((allowed) => {
      looking = false;
      if (allowed !== null) known = allowed;
      for (const listener of listeners) listener(allowed ?? false);
      if (allowed === null && listeners.size) retry = setTimeout(lookUp, RETRY_MS);
    });
}

/** Records that the server let this session do something only an owner or admin may do, so a decision read earlier as
 * "not allowed" is replaced by what the server just proved. */
export function confirmOwnerOrAdmin(): void {
  if (known === true) return;
  known = true;
  for (const listener of listeners) listener(true);
}

export function useOwnerOrAdmin(): boolean | null {
  const [allowed, setAllowed] = useState<boolean | null>(known ?? (retry ? false : null));
  useEffect(() => {
    listeners.add(setAllowed);
    if (known !== null) setAllowed(known);
    else if (retry) setAllowed(false);
    else lookUp();
    return () => {
      listeners.delete(setAllowed);
    };
  }, []);
  return allowed;
}
