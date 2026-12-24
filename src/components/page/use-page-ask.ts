import { useCallback } from "react";

import { openPageFor } from "@/lib/open-page";
import { usePageLayout } from "@/lib/page-layout";
import { t } from "@/lib/i18n";
import { randomUuid } from "@/lib/random-uuid";
import { useStoreRef } from "@/state/store-ref";

/** Sends what the person asks on a page to the page's chat. A bot's chat gets the open page with it. A room can't, so
 * there the words name the page. */
export function usePageAsk(threadId: string, title: string): (text: string) => void {
  const store = useStoreRef();
  return useCallback((text: string) => {
    const { bots, groups } = store.state();
    const group = groups.find((one) => one.threadId === threadId);
    if (group) return void store.dispatch({ type: "sendGroup", groupId: group.id, threadId, text: t("page.askAbout", { title, text }), sendId: randomUuid() });
    const bot = bots.find((one) => one.threadId === threadId || one.tasks?.some((task) => task.threadId === threadId));
    const page = openPageFor(threadId);
    if (bot) store.dispatch({ type: "send", typed: true, botId: bot.id, threadId, text, sendId: randomUuid(), ...(page ? { openPage: page } : {}) });
  }, [store, threadId, title]);
}

/** Puts the cursor in the message box beside the page, to ask about what is selected there. */
export const useAskAboutPage = (): (() => void) => usePageLayout().ask;
