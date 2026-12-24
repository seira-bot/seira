import type { RefObject } from "react";
import { Bug, Plug, Users } from "lucide-react";
import type { Bot } from "@/state/store";
import type { TeamPerson } from "@/state/team-people";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { ui } from "@/lib/ui-anchor";
import type { LocaleKey } from "@/locales";
import type { MentionRowKind } from "@/lib/mention-row-kinds";
import { normalizeState } from "@/lib/mascot";
import { mentionRowDescription } from "@/lib/mentions";
import { BotAvatar } from "./Avatar";
import { ComposerMenuRow } from "./ComposerMenuRow";
import type { MenuMotion } from "./MenuMotion";
import { PersonFace } from "./TeamOwner";
import { ServiceIcon } from "./ServiceIcon";
import { DEVS_TAG } from "../../shared/devs-mention";
import { roomDepartments, roomTagAt } from "../../shared/room-mentions";
import type { RoomMentionGroup } from "../../shared/wire";

/** A connected app or an MCP server the bot of a direct chat can use. Tagging one only inserts its name. */
export type MentionTool = { kind: "app" | "mcp"; slug: string; logo?: string | null; domain?: string | null; blurb?: string };

/** One row of the @ list: a bot, a tool of that bot, a teammate on a Team Cloud, a whole team, a room's named group, everyone, or the Seira team (@devs). */
export type MentionChoice = { id: string; name: string; bot?: Bot; tool?: MentionTool; person?: TeamPerson; team?: { count: number; inRoom?: true; custom?: true }; all?: { count: number }; devs?: true; aliases?: readonly string[] };

/** The last row of every @ list: a message that tags it is a bug report the app sends to the Seira team. */
export const DEVS_CHOICE: MentionChoice = { id: "__devs__", name: DEVS_TAG, devs: true };

/** A room's first @ rows: `@room` reaches every member, as `@everyone` and `@all` do (none when a member is named so),
 * then each department of the room's members and each of its named groups, which reach their members here. */
export function roomChoices(members: readonly (Pick<Bot, "name" | "section" | "hidden"> & { id?: string })[], groups?: readonly RoomMentionGroup[]): MentionChoice[] {
  const active = members.filter((member) => !member.hidden);
  const departments = roomDepartments(active, groups).filter((tag) => tag.members.length > 0);
  const room: MentionChoice[] = roomTagAt("room", [...active, ...departments].map(({ name }) => name)) === undefined ? [] : [{ id: "__everyone__", name: "room", aliases: ["everyone", "all"] }];
  return [...room, ...departments.map((department) => ({ id: `team:${department.name}`, name: department.name, team: { count: department.members.length, inRoom: true as const, ...(department.custom ? { custom: true as const } : {}) } }))];
}

/** The @ list's rows for a Team Cloud's teammates, after the bots. */
export function teammateChoices(people: readonly TeamPerson[]): MentionChoice[] {
  return people.map((person) => ({ id: `person:${person.email}`, name: person.name, person }));
}

const MENTION_KIND_LABEL: Record<MentionRowKind, LocaleKey> = {
  agent: "composer.mention.agent",
  app: "composer.mention.app",
  mcp: "composer.mention.mcp",
  person: "composer.mention.person",
  team: "composer.mention.team",
  group: "composer.mention.group",
  channel: "composer.mention.channel",
  devs: "composer.mention.devs",
};

export function mentionRowKind(choice: MentionChoice): MentionRowKind {
  if (choice.bot) return "agent";
  if (choice.tool) return choice.tool.kind;
  if (choice.person) return "person";
  if (choice.devs) return "devs";
  if (choice.team) return choice.team.custom ? "group" : "team";
  return "channel";
}

/** The composer's @ list, shared by every composer that tags bots. */
export function MentionMenu({ listRef, motion, choices, highlight, everyoneCount, onPick, onHighlight, className }: {
  listRef: RefObject<HTMLDivElement | null>;
  motion: MenuMotion;
  choices: MentionChoice[];
  highlight: number;
  everyoneCount: number;
  onPick: (choice: MentionChoice) => void;
  onHighlight: (index: number) => void;
  className?: string;
}) {
  if (!motion.shown) return null;
  return (
    <div
      ref={listRef}
      role="listbox"
      data-ui={ui("composer.mention")}
      aria-label={t("composer.mention.aria")}
      className={cn("absolute bottom-full start-2 z-20 mb-2 max-h-72 w-72 overflow-x-hidden overflow-y-auto overscroll-contain rounded-xl border border-hairline/40 bg-raised shadow-lg", motion.className, className)} {...motion.exitProps}
    >
      {choices.map((choice, i) => {
        const description = choice.person ? "" : choice.tool ? choice.tool.blurb ?? "" : choice.devs ? t("composer.mention.devsDesc") : mentionRowDescription(choice.bot ? { kind: "bot", title: choice.bot.title.trim() || (choice.bot.chiefOfStaff ? t("chat.chiefOfStaff") : "") }
          : choice.team ? { kind: choice.team.inRoom ? "roomTeam" : "team", count: choice.team.count }
            : choice.all ? { kind: "all", count: choice.all.count } : { kind: "everyone", count: everyoneCount });
        return (
          <ComposerMenuRow
            key={choice.id}
            id={`composer-mention-${choice.id}`}
            data-mention-index={i}
            role="option"
            aria-selected={i === highlight}
            onClick={() => onPick(choice)}
            onMouseEnter={() => onHighlight(i)}
            selected={i === highlight}
            icon={choice.bot ? (
              <BotAvatar
                bot={choice.bot}
                state={normalizeState(choice.bot.mascotExpression) ?? "happy"}
                size={24}
                animated={i === highlight}
              />
            ) : choice.tool ? choice.tool.kind === "app" ? (
              <ServiceIcon card={{ logo: choice.tool.logo ?? null, domain: choice.tool.domain ?? null, label: choice.name }} className="size-6" />
            ) : (
              <span className="flex size-6 items-center justify-center rounded-full bg-raised text-ink-secondary">
                <Plug size={14} aria-hidden="true" />
              </span>
            ) : choice.person ? <PersonFace person={choice.person} size={24} /> : choice.devs ? (
              <span className="flex size-6 items-center justify-center rounded-full bg-raised text-ink-secondary">
                <Bug size={14} aria-hidden="true" />
              </span>
            ) : (
              <span className="flex size-6 items-center justify-center rounded-full bg-raised text-ink-secondary">
                <Users size={14} aria-hidden="true" />
              </span>
            )}
            name={choice.name}
            description={description || undefined}
            kind={t(MENTION_KIND_LABEL[mentionRowKind(choice)])}
          />
        );
      })}
    </div>
  );
}
