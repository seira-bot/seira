import type { Notification } from "../../shared/notification.ts";
import { runCommand } from "../commands.ts";
import { logNotification } from "../message-db.ts";
import type { BotRecord } from "../store.ts";
import type { GroupResult } from "../subagent-groups/scheduler.ts";
import { LOCAL_APPROVER } from "../subagent-groups/store.ts";
import { resultNotification } from "./result-notification.ts";

export interface GroupNoticeDeps {
  /** Puts the notification where this person finds it, or null when they may not have it. Without a person, the owner. */
  route(notification: Notification, person: string | undefined): Notification | null;
  announce(notification: Notification): void;
}

/** Tells the person who approved a group that its result is in the chat, once for each result: the notification and the
 * note that it was made are stored in one transaction, so a result that is delivered again is not announced again. */
export function createGroupNotice({ route, announce }: GroupNoticeDeps) {
  return ({ deliveryId, chat, approvedBy, tasks }: GroupResult, bot: BotRecord, text: string): void => {
    // Nothing came of a group that the person stopped as a whole.
    if (approvedBy === undefined || !tasks.some(({ status }) => status === "completed" || status === "failed")) return;
    const made: Notification[] = [];
    runCommand({ kind: "subagent-group.notified", key: deliveryId }, () => {
      const person = approvedBy === LOCAL_APPROVER ? undefined : approvedBy;
      const notification = resultNotification(bot, chat.threadId, text, (one) => route(one, person));
      if (notification) made.push(logNotification(notification));
    });
    for (const notification of made) announce(notification);
  };
}
