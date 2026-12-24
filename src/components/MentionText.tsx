import { Fragment, type CSSProperties } from "react";
import { resolveMentionGroupChips, type GroupMentionPeer } from "@/lib/mention-groups";
import { mentionClassName, mentionRanges, type EveryoneTags, type MentionPeer, type MentionPerson } from "@/lib/mentions";
import { MentionGroupChipList } from "./MentionGroupChip";

export function MentionText({ text, peers, everyone = false, person }: {
  text: string; peers: readonly MentionPeer[]; everyone?: EveryoneTags; person?: MentionPerson;
}) {
  let end = 0;
  const parts = mentionRanges(text, peers, everyone, person).map((range) => {
    const prefix = text.slice(end, range.start);
    end = range.end;
    const style = range.color ? { "--mention-color": range.color } as CSSProperties : undefined;
    return <Fragment key={range.start}>{prefix}<span className={mentionClassName(range)} style={style}>{text.slice(range.start, range.end)}</span></Fragment>;
  });
  return <>{parts}{text.slice(end)}</>;
}

/** Whom the group tags of a room message reach. */
export function MentionGroupChips({ text, peers }: { text: string; peers: readonly MentionPeer[] }) {
  const chips = resolveMentionGroupChips(text, peers as readonly GroupMentionPeer[], "room");
  return chips.length > 0 && <span className="ml-1.5 inline-flex align-middle"><MentionGroupChipList chips={chips} /></span>;
}
