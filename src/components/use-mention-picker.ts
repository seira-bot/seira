import { useEffect, useMemo, useRef, useState, type ComponentProps, type KeyboardEvent, type RefObject } from "react";
import { hiddenFromSidebar, useViewerEmail } from "@/lib/default-bot";
import { sameDrawnBots } from "@/lib/drawn-bots";
import type { mentionPicksFor } from "@/lib/mention-picks";
import { mentionChoicesForQuery, mentionQueryAt, type EveryoneTags, type MentionPeer } from "@/lib/mentions";
import { useMentionTools } from "@/lib/use-mention-tools";
import type { Bot, Group } from "@/state/store";
import { useStoreSelector } from "@/state/store-select";
import { useTeammates } from "@/state/team-people";
import { roomDepartments } from "../../shared/room-mentions";
import { DEVS_CHOICE, roomChoices, teammateChoices, type MentionChoice, type MentionMenu } from "./MentionMenu";
import { useMenuMotion } from "./MenuMotion";

/** The @ list of one message box: who a message can tag from this chat, the open list and its keys, and the names the box marks. */
export function useMentionPicker({ text, caret, onEdit, inputRef, picks, bot, group, members }: {
  text: string;
  caret: number;
  onEdit: (text: string, caret: number) => void;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  picks: ReturnType<typeof mentionPicksFor>;
  bot?: Bot;
  group?: Group;
  members?: Bot[];
}) {
  const bots = useStoreSelector((s) => s.bots, sameDrawnBots);
  const macAppStore = useStoreSelector((s) => Boolean(s.config?.macAppStore));
  const teammates = useTeammates();
  const viewer = useViewerEmail();
  const listRef = useRef<HTMLDivElement>(null);
  const [highlight, setHighlight] = useState(0);
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  const mention = mentionQueryAt(text, caret);
  const tools = useMentionTools(group ? undefined : bot, Boolean(mention) && mention?.start !== dismissedAt);
  const choices = useMemo(() => {
    if (!mention || mention.start === dismissedAt) return [];
    const pool: MentionChoice[] = group
      ? [
          ...(!group.dm ? roomChoices(members ?? []) : []),
          ...(members ?? []).map((member) => ({ id: member.id, name: member.name, bot: member })),
        ]
      : bots
          .filter((member) => member.id !== bot?.id && !member.hidden && !hiddenFromSidebar(member, viewer))
          .map((member) => ({ id: member.id, name: member.name, bot: member }));
    return mentionChoicesForQuery([...pool, ...(group ? [] : tools), ...teammateChoices(teammates.people), ...(macAppStore ? [] : [DEVS_CHOICE])], mention.query);
  }, [mention, dismissedAt, bots, bot?.id, group, members, teammates, viewer, tools, macAppStore]);
  const open = choices.length > 0;
  const motion = useMenuMotion(open);

  useEffect(() => setHighlight(0), [mention?.start, mention?.query]);
  useEffect(() => {
    if (!open) return;
    listRef.current?.querySelector<HTMLElement>(`[data-mention-index="${highlight}"]`)?.scrollIntoView({ block: "nearest" });
  }, [highlight, open]);

  const pick = (peer: MentionChoice) => {
    if (!mention) return;
    const at = mention.start + peer.name.length + 2;
    picks.pick(peer);
    onEdit(`${text.slice(0, mention.start)}@${peer.name} ${text.slice(caret)}`, at);
    setDismissedAt(mention.start);
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.setSelectionRange(at, at);
    });
  };
  /** True when the open list took the key. */
  const keyDown = (e: KeyboardEvent): boolean => {
    if (!open) return false;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      const delta = e.key === "ArrowDown" ? 1 : -1;
      setHighlight((h) => (h + delta + choices.length) % choices.length);
    } else if (e.key === "Enter" || e.key === "Tab") {
      pick(choices[highlight]);
    } else if (e.key === "Escape") {
      setDismissedAt(mention?.start ?? null);
    } else {
      return false;
    }
    e.preventDefault();
    return true;
  };

  const named = group
    ? [...(members ?? []), ...(group.dm ? [] : roomDepartments(members ?? []).map(({ name }) => ({ name })))]
    : [...bots.filter((member) => member.id !== bot?.id), ...tools.map(({ name }) => ({ name }))];
  const peers: MentionPeer[] = [...named, ...teammates.peers];
  const everyone: EveryoneTags = group && !group.dm ? "room" : false;
  const menu: ComponentProps<typeof MentionMenu> = {
    listRef, motion, choices, highlight,
    everyoneCount: (members ?? []).filter((member) => !member.hidden).length,
    onPick: pick, onHighlight: setHighlight,
  };
  return { open, menu, keyDown, peers, everyone, reopen: () => setDismissedAt(null) };
}
