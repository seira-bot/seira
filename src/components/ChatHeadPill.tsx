import { ChevronDown, Crown, Lock, UserRound, Users } from "lucide-react";
import type { ComponentProps } from "react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { Bot } from "@/state/store"; import { useStoreSelector } from "@/state/store-select";
import { BotAvatar } from "./Avatar";
import { ELEVATED_FLOAT, ELEVATED_HOVER } from "./elevated";
import { TaskPicker } from "./TaskPicker";
import { BOT_PANEL_ID } from "./bot-panel/side-panel";
import { sharedChatAudience } from "./TeamPrivateChatsLine";

const CHEVRON_MOTION = "duration-[140ms] ease-[cubic-bezier(.22,1,.36,1)]";

export type ChatHeadPrivacy = { kind: "private" } | { kind: "ownHelper" } | { kind: "shared"; team: string; onlyPeopleAdded?: boolean; sharedWith?: string } | null;

const PRIVACY_ICONS = { private: Lock, ownHelper: UserRound, shared: Users } as const;

function privacyLabelOf(privacy: ChatHeadPrivacy): string | null {
  switch (privacy?.kind) {
    case "private": return t("team.privateHeader");
    case "ownHelper": return t("team.ownHelperHeader");
    case "shared": return sharedChatAudience(privacy.team, privacy.onlyPeopleAdded, privacy.sharedWith);
    default: return null;
  }
}

/** The chat header's identity: the bot's face and name in one pill, which opens and closes the bot panel, and beside it the
 * open conversation's title, which opens the switcher between the bot's conversations. A team chat says who can read it
 * with one quiet glyph. */
export function ChatHeadPill({ bot, avatar, privacy, onToggle, renameThread }: {
  bot: Bot;
  avatar: Pick<ComponentProps<typeof BotAvatar>, "state" | "motion" | "motionKey" | "animated">;
  privacy: ChatHeadPrivacy;
  onToggle: () => void;
  /** The header menu's Rename thread: the title chip turns into a field until it is done. */
  renameThread?: { active: boolean; onDone: () => void };
}) {
  const open = useStoreSelector((state) => state.settingsOpen);
  const privacyLabel = privacyLabelOf(privacy);
  const PrivacyIcon = privacy ? PRIVACY_ICONS[privacy.kind] : Users;
  const label = t("chat.openProfileAria", { name: bot.name });
  const chief = t("chat.chiefOfStaff"), botTitle = bot.title.trim();
  const role = bot.chiefOfStaff && botTitle.toLocaleLowerCase() === chief.toLocaleLowerCase() ? "" : botTitle;
  const sharedMain = privacy?.kind === "shared" && bot.threadId === bot.mainThreadId;
  return (
    <>
      <button
        type="button"
        data-chathead-pill
        data-tour="bot-pill"
        onClick={onToggle}
        title={t("chat.openBotPanel")}
        aria-label={label}
        aria-expanded={open}
        aria-controls={open ? BOT_PANEL_ID : undefined}
        className={cn("group flex min-w-0 max-w-full items-center gap-2 overflow-hidden rounded-full py-[7.5px] pl-[7.5px] pr-[13.5px] text-ink", ELEVATED_FLOAT, ELEVATED_HOVER)}
      >
        <BotAvatar bot={bot} size={24} {...avatar} />
        <span dir="auto" className="min-w-0 truncate text-[14px] font-semibold leading-5">{bot.name}</span>
        {bot.chiefOfStaff && <Crown size={13} aria-hidden="true" className="shrink-0 text-warning" />}
        {(role || bot.chiefOfStaff) && <span data-chathead-role dir="auto" title={role || chief} className="min-w-0 max-w-[12rem] truncate text-[13px] leading-5 text-ink-tertiary max-md:hidden @max-[30rem]/chathead:hidden">{role || chief}</span>}
        {privacyLabel && (
          <span data-chathead-privacy={privacy?.kind} title={privacyLabel} className="flex shrink-0 text-ink-tertiary">
            <PrivacyIcon size={13} aria-hidden="true" />
            <span className="sr-only">{privacyLabel}</span>
          </span>
        )}
        <ChevronDown size={14} aria-hidden="true" data-chathead-chevron className={cn("shrink-0 text-ink-tertiary transition-transform motion-reduce:transition-none", CHEVRON_MOTION, open && "rotate-180")} />
      </button>
      <TaskPicker bot={bot} untitledLabel={sharedMain ? t("task.sharedChat") : undefined} rename={renameThread} />
    </>
  );
}
