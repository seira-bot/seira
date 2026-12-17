import { ChevronRight } from "lucide-react";
import { t } from "@/lib/i18n";
import { useShowThreads } from "@/lib/thread-preferences";
import { formatTokens, hasFiniteCost, headlineTokens } from "@/lib/usage";
import { formatCost } from "@/lib/usage-trace";
import { openThread } from "@/state/thread-navigation";
import { useStore } from "@/state/store";
import { useStoreRef } from "@/state/store-ref";
import { BotAvatar } from "../Avatar";
import { SettingsEmptyRow, SettingsGroup, SettingsRows } from "../SettingsPrimitives";
import type { UsageGroup, UsageSummary } from "./usage-groups";

const TOP_CHATS = 10;

function ChatRow({ group }: { group: UsageGroup }) {
  const { state } = useStore();
  const store = useStoreRef();
  const showThreads = useShowThreads();
  const threadId = group.key.slice("thread:".length);
  const chat = group.chat;
  const bot = chat ? state.bots.find((candidate) => candidate.id === chat.ownerId) : undefined;
  const title = chat?.title ?? t(threadId ? "usage.chats.gone" : "usage.chats.private");
  const owner = chat?.ownerName ?? group.label;
  const open = () => {
    if (!chat) return;
    const ref = store;
    if (ref.state().appSettingsOpen) ref.dispatch({ type: "toggleAppSettings", open: false });
    openThread(ref.dispatch, { botId: chat.ownerId, threadId }, ref.state(), showThreads);
  };
  const body = (
    <>
      <span className="flex size-[22px] shrink-0 items-center justify-center">
        {bot ? <BotAvatar bot={bot} state="idle" size={22} animated={false} />
          : <span className="flex size-[22px] items-center justify-center rounded-full bg-raised text-[10px] font-semibold text-ink-secondary">{owner.slice(0, 1).toUpperCase()}</span>}
      </span>
      <span className="min-w-0">
        <span className="block truncate text-[14px] text-ink">{title}</span>
        <span className="block truncate text-[12px] text-ink-tertiary">{owner} · {t("usage.page.turns", { count: String(group.turns) })}</span>
      </span>
      <span className="flex items-center gap-3 text-[13px] tabular-nums text-ink-secondary">
        <span className="hidden min-w-[3.5rem] text-right sm:inline">{formatTokens(headlineTokens(group))}</span>
        <span className="min-w-[3.5rem] text-right text-ink">{hasFiniteCost(group.costUsd) ? formatCost(group.costUsd) : "—"}</span>
        <ChevronRight size={14} className={chat ? "text-ink-tertiary" : "invisible"} aria-hidden="true" />
      </span>
    </>
  );
  const layout = "grid w-full grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-3 rounded-xl px-3 py-2.5 text-left";
  return (
    <li data-usage-chat={threadId}>
      {chat
        ? <button type="button" onClick={open} className={`${layout} cursor-pointer hover:bg-raised/50`}>{body}</button>
        : <div className={layout}>{body}</div>}
    </li>
  );
}

/** The period's chats that cost the most, each opening its chat. */
export function TopChats({ summary }: { summary: UsageSummary | null }) {
  const groups = summary?.groupBy === "thread"
    ? summary.groups.filter((group) => headlineTokens(group) > 0 || (hasFiniteCost(group.costUsd) && group.costUsd > 0)).slice(0, TOP_CHATS)
    : null;
  return (
    <SettingsGroup label={t("usage.chats.title")} block="top-chats">
      <SettingsRows>
        {!groups ? <SettingsEmptyRow>{t("common.checking")}</SettingsEmptyRow>
          : !groups.length ? <SettingsEmptyRow>{t("usage.page.whereEmpty")}</SettingsEmptyRow>
          : <ul className="flex flex-col p-1" data-testid="usage-top-chats">{groups.map((group) => <ChatRow key={group.key} group={group} />)}</ul>}
      </SettingsRows>
    </SettingsGroup>
  );
}
