// Tells the server's admins once when an update has kept bots from starting work for too long, with the steps that close it.
import { readFileSync } from "node:fs";

import { writeFileAtomic } from "./atomic.ts";
import type { Notification } from "./notify.ts";
import { serverLine } from "./server-lines.ts";

/** How long an update may hold bot turns before a refused turn tells the admins. */
export const UPDATE_HOLD_NOTICE_MS = 30 * 60_000;

/** Stands for a hold whose update can't be read, so that a later one is told again. */
const UNKNOWN = Symbol("unknown update");

function toldFrom(file: string): string | null {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as { id?: unknown } | null;
    return typeof raw?.id === "string" ? raw.id : null;
  } catch {
    return null;
  }
}

/** Call the result for each turn that starts or is refused, with whether an update refused it. `tell` runs once for each update, across restarts of this server;
 * when the file can't be written, once for each start. */
export function createUpdateHoldNotice(options: {
  file: string;
  /** `since` is null when the start is not known: it then counts from the first turn refused. */
  holding(): { id: string; since: number | null } | null;
  tell(): void;
  now?: () => number;
}): (refused: boolean) => void {
  const now = options.now ?? Date.now;
  let told: string | typeof UNKNOWN | null = toldFrom(options.file);
  let first: { id: string; at: number } | null = null;
  return (refused) => {
    if (!refused) {
      first = null;
      if (told === UNKNOWN) told = null;
      return;
    }
    const held = options.holding();
    if (!held || (held.since === null ? UNKNOWN : held.id) === told) return;
    if (first?.id !== held.id) first = { id: held.id, at: now() };
    if (now() - (held.since ?? first.at) <= UPDATE_HOLD_NOTICE_MS) return;
    told = held.since === null ? UNKNOWN : held.id;
    try {
      if (told !== UNKNOWN) writeFileAtomic(options.file, JSON.stringify({ id: told }), { mode: 0o600 });
    } catch {}
    try {
      options.tell();
    } catch (error) {
      console.warn(`update hold notice: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
}

export function updateHoldNotification(bot: { id: string; name: string; threadId: string }, language: string | undefined): Notification {
  return {
    kind: "incident", botId: bot.id, botName: bot.name, threadId: bot.threadId,
    title: serverLine(language, "server.updateHold.title"), body: serverLine(language, "server.updateHold.body"),
  };
}
