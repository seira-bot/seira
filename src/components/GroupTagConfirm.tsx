import { useState, type ReactNode, type RefObject } from "react";
import { Users } from "lucide-react";

import { t } from "@/lib/i18n";
import type { Group } from "@/state/store";
import { useStoreRef } from "@/state/store-ref";
import { GROUP_TAG_WAKE_CAP, groupTagWakes } from "../../shared/group-tag-cap";
import { ConfirmDialog } from "./ConfirmDialog";

/** Asks before a room line whose group tags wake more bots than the cap. While it asks, nothing about the draft
 * changes, so Cancel leaves it as it was. */
export function useGroupTagConfirm(group: Group | undefined): {
  /** Opens the question and returns true when this line needs a yes first. */
  asks: (text: string, picked?: readonly string[]) => boolean;
  dialog: (send: () => void, returnFocusRef: RefObject<HTMLElement | null>) => ReactNode;
} {
  const store = useStoreRef();
  const [count, setCount] = useState(0);
  return {
    asks: (text, picked) => {
      if (!group) return false;
      const { bots, config } = store.state();
      const members = group.memberIds.flatMap((id) => bots.find((bot) => bot.id === id) ?? []);
      const wakes = groupTagWakes(text, members, { holds: group.holds, paused: config?.heldBots, picked, groups: group.mentionGroups }).length;
      if (wakes <= GROUP_TAG_WAKE_CAP) return false;
      setCount(wakes);
      return true;
    },
    dialog: (send, returnFocusRef) => (
      <ConfirmDialog
        open={count > 0}
        tone="neutral"
        icon={<Users size={18} />}
        title={t("room.groupTag.title", { count })}
        body={t("room.groupTag.body", { count, room: group?.name ?? "" })}
        confirmLabel={t("room.groupTag.send")}
        onCancel={() => setCount(0)}
        onConfirm={() => { setCount(0); send(); }}
        returnFocusRef={returnFocusRef}
      />
    ),
  };
}
