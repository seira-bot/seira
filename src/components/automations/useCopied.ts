import { useCallback, useEffect, useState } from "react";

export const COPIED_MS = 1_800;

/** What was just copied, for its "Copied" label. Each copy restarts the time, and nothing is left to run once the
 * component is gone. */
export function useCopied(): [string | null, (what: string) => void] {
  // An object, so that a second copy of the same thing is a change too.
  const [copied, setCopied] = useState<{ what: string } | null>(null);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(null), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);
  return [copied?.what ?? null, useCallback((what: string) => setCopied({ what }), [])];
}
