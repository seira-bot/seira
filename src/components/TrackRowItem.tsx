import { Flag, FlagOff } from "lucide-react";

import { t } from "@/lib/i18n";
import { useOptionalStoreRef } from "@/state/store-ref";
import type { StoreRef } from "@/state/store-ref-context";
import { useTrackAction } from "@/state/thread-tracking";

type Props = { ownerId: string; threadId: string; onPicked: () => void };

/** "Track this" or "Don't track" in a thread's row menu. */
export function TrackRowItem(props: Props) {
  const store = useOptionalStoreRef();
  return store && <Item {...props} store={store} />;
}

function Item({ ownerId, threadId, onPicked, store }: Props & { store: StoreRef }) {
  const { bots, groups } = store.state();
  const action = useTrackAction(bots.find((bot) => bot.id === ownerId) ?? groups.find((group) => group.id === ownerId), threadId, bots, store.dispatch);
  if (!action) return null;
  return (
    <button type="button" data-track-thread onClick={() => { onPicked(); void action.toggle(); }}
      className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[14px] leading-[18px] text-ink hover:bg-menu-hover">
      {action.tracked ? <FlagOff size={16} aria-hidden="true" /> : <Flag size={16} aria-hidden="true" />}{t(action.tracked ? "tracking.untrack" : "tracking.track")}
    </button>
  );
}
