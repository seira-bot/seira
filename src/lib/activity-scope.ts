import { useState } from "react";
import type { Bot } from "@/state/store";

export type ActivityScope = "thread" | "all";

/** The open thread's activity first; "All threads" shows every thread of the bot. */
export function useActivityScope(bot: Pick<Bot, "threadId">): { scope: ActivityScope; setScope: (scope: ActivityScope) => void; threadId: string | undefined } {
  const [scope, setScope] = useState<ActivityScope>("thread");
  return { scope, setScope, threadId: scope === "thread" ? bot.threadId : undefined };
}
