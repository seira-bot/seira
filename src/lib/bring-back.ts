import { useEffect, useState } from "react";

/** Whether this computer's bots moved to a server of the person's own: its copy is stopped, so choosing This computer
 * brings the bots back (main asks first) instead of switching. False in a browser and on an older app. */
export function useBringBack(): boolean {
  const [offered, setOffered] = useState(false);
  useEffect(() => {
    let alive = true;
    void window.ogb?.workspaces?.state?.().then((state) => { if (alive) setOffered(state?.bringBack === true); }).catch(() => {});
    return () => { alive = false; };
  }, []);
  return offered;
}
