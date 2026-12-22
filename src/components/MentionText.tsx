import { Fragment, type CSSProperties } from "react";
import { resolveMentionGroupChips, type GroupMentionPeer } from "@/lib/mention-groups";
import { mentionClassName, mentionRanges, type EveryoneTags, type MentionPeer, type MentionPerson } from "@/lib/mentions";
import { MentionGroupChipList } from "./MentionGroupChip";

export function MentionText({ text, peers, everyone = false, person, showGroupChips = false }: {
  text: string; peers: readonly MentionPeer[]; everyone?: EveryoneTags; person?: MentionPerson; showGroupChips?: boolean;
}) {
  let end = 0;
  const parts = mentionRanges(text, peers, everyone, person).map((range) => {
    const prefix = text.slice(end, range.start);
    end = range.end;
    const style = range.color ? { "--mention-color": range.color } as CSSProperties : undefined;
    return <Fragment key={range.start}>{prefix}<span className={mentionClassName(range)} style={style}>{text.slice(range.start, range.end)}</span></Fragment>;
  });
  const chips = showGroupChips && everyone === "room"
    ? resolveMentionGroupChips(text, peers as readonly GroupMentionPeer[], everyone)
    : [];
  return <>{parts}{text.slice(end)}{chips.length > 0 && <span className="ml-1.5 inline-flex align-middle"><MentionGroupChipList chips={chips} /></span>}</>;
}
