import { PersonAvatar } from "../Avatar";
import { useStoreSelector } from "@/state/store-select";

/** Where a person's run of messages begins in Panel's flat chat: their face, their name and the time, the same shape
 * as a bot's turn head, so every row starts on one edge like Slack's. */
export function PersonTurnHead({ name, own, time }: { name: string; own: boolean; time: string }) {
  const profile = useStoreSelector((state) => state.config?.profile);
  return (
    <div data-turn-head="" data-person-head="" className="relative mb-1 flex min-h-[18px] flex-wrap items-baseline gap-x-2">
      <span aria-hidden="true" className="absolute -start-[46px] top-0 flex">
        <PersonAvatar profile={own ? profile : undefined} size={32} />
      </span>
      <span dir="auto" className="text-[0.875rem] font-semibold text-ink">{name}</span>
      <span className="text-[0.75rem] tabular-nums text-ink-tertiary">{time}</span>
    </div>
  );
}
