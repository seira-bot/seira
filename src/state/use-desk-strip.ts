import { useEffect, useRef, useState } from "react";

import { useBotDockBots } from "@/components/BotDock";
import { botShowsUnread } from "@/lib/bot-unread";
import { activeLocale, t } from "@/lib/i18n";
import { DESK_STRIP_LIMITS, type DeskStripFeed, type DeskStripState } from "../../shared/desk-strip";
import { glanceBotInputs } from "./glance-feed";
import type { AppState, Bot } from "./store";
import { useStoreSelector } from "./store-select";

const SEND_DELAY_MS = 250;
const clip = (text: string, max: number): string => { const all = [...text]; return all.length > max ? `${all.slice(0, max - 1).join("").trimEnd()}…` : text; };

/** Security: the strip shows over other apps, so a bot goes in as a name, a picture and a mark, never with what it says or does. */
export function buildDeskStripFeed(bots: readonly Bot[], queued: AppState["pendingQueued"]): DeskStripFeed {
  const shown = bots.slice(0, DESK_STRIP_LIMITS.bots);
  return {
    version: 1,
    bots: glanceBotInputs(shown, queued).map((bot, index) => ({
      botId: bot.botId,
      threadId: bot.threadId,
      name: clip(bot.name, DESK_STRIP_LIMITS.name),
      avatarUrl: bot.avatarUrl ?? null,
      color: bot.color ?? null,
      state: bot.status.waiting ? "waiting" : bot.status.working ? "working" : "idle",
      unread: botShowsUnread(shown[index]!),
    })),
    labels: { strip: t("botDock.aria"), hide: t("botDock.hide"), working: t("chat.activity.working"), waiting: t("sidebar.preview.waiting"), unread: t("task.unread") },
  };
}

/** This desktop's choice for the strip above other apps; null in a browser, in an older app, and until it is read. */
export function useDeskStripState(): DeskStripState | null {
  const bridge = typeof window === "undefined" ? undefined : window.ogb?.deskStrip;
  const [state, setState] = useState<DeskStripState | null>(null);
  useEffect(() => {
    if (!bridge) return;
    let alive = true, heard = false;
    const stop = bridge.onChange((next) => { heard = true; if (alive) setState(next); });
    void bridge.state().then((next) => { if (alive && !heard) setState(next); }).catch(() => {});
    return () => { alive = false; stop(); };
  }, [bridge]);
  return state;
}

/** Tells the desktop app who is in the strip above other apps. Nothing is sent while the strip is off. */
export function useDeskStrip(bots: Bot[]): void {
  const on = useDeskStripState()?.on === true;
  const shown = useBotDockBots(bots, on).bots;
  const queued = useStoreSelector((state) => state.pendingQueued);
  const lang = activeLocale();
  const sent = useRef("");
  useEffect(() => {
    if (!on) { sent.current = ""; return; }
    const timer = setTimeout(() => {
      const feed = buildDeskStripFeed(shown, queued), json = JSON.stringify(feed);
      if (json === sent.current) return;
      sent.current = json;
      window.ogb?.deskStrip?.feed(feed);
    }, SEND_DELAY_MS);
    return () => clearTimeout(timer);
  }, [on, shown, queued, lang]);
}
