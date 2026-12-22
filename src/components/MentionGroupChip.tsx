import { useState } from "react";
import { Users } from "lucide-react";

import { formatMentionGroupMembers, type MentionGroupChip } from "@/lib/mention-groups";

export function MentionGroupChipBadge({ chip }: { chip: MentionGroupChip }) {
  const [open, setOpen] = useState(false);
  const label = formatMentionGroupMembers(chip);

  return (
    <span
      className="relative inline-flex"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      <span
        tabIndex={0}
        role="note"
        aria-label={label}
        data-mention-group-chip={chip.label}
        data-mention-group-count={chip.count}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onKeyDown={(event) => { if (event.key === "Escape") setOpen(false); }}
        className="inline-flex items-center gap-1 rounded-full border border-hairline/70 bg-raised px-2 py-0.5 text-[11px] font-medium text-ink-secondary outline-none focus-visible:outline-2 focus-visible:outline-focus"
      >
        <Users size={11} aria-hidden="true" />
        <span>{chip.tag}</span>
        <span className="tabular-nums text-ink">{chip.count}</span>
      </span>
      {open && (
        <span
          role="tooltip"
          data-mention-group-tooltip={chip.label}
          className="absolute bottom-full left-0 z-40 mb-1.5 w-max max-w-[240px] rounded-lg border border-hairline/70 bg-panel px-2.5 py-1.5 text-[11px] leading-snug text-ink shadow-lg"
        >
          {chip.members.join(", ")}
        </span>
      )}
    </span>
  );
}

export function MentionGroupChipList({ chips }: { chips: readonly MentionGroupChip[] }) {
  if (!chips.length) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5" data-mention-group-chips="">
      {chips.map((chip) => (
        <MentionGroupChipBadge key={chip.label.toLowerCase()} chip={chip} />
      ))}
    </div>
  );
}
