import { useEffect } from "react";
import { showBrowserCount } from "@/lib/browser-count";
import { useInboxSupport, useInboxView } from "@/state/inbox";
import { useNeedsYou, useNeedsYouLive } from "@/state/needs-you";
import { waitingCount } from "./inbox-view";

/** How many things need this person: the one number of the Inbox, the window's bar, the tab title and the app's icon.
 * `changed` reads it again for someone without an Inbox, where no new Inbox list does. */
export function useNeedsYouCount(changed?: unknown): number {
  const support = useInboxSupport();
  return waitingCount(useNeedsYou(support === "no" ? changed : undefined), useInboxView());
}

/** Shows the number outside the page: on the desktop app's icon and tray, or in the browser tab's title. */
export function NeedsYouBadge({ changed }: { changed: unknown }): null {
  const count = useNeedsYouCount(changed);
  useNeedsYouLive();
  useEffect(() => {
    if (window.ogb?.setUnreadCount) window.ogb.setUnreadCount(count);
    else showBrowserCount(count);
  }, [count]);
  return null;
}
