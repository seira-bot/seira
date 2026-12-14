import type { ModelSelection } from "../contracts.ts";
import type { VisibleSet } from "../bot-visibility.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { BotRecord, GroupRecord, Store, TaskRecord } from "../store.ts";
import { purgeAtOf } from "../thread-trash.ts";
import type { GroupTask, WireBot, WireGroup, WireTask } from "../../shared/wire.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface TrashedThreadEntry {
  kind: "bot" | "room";
  ownerId: string;
  ownerName: string;
  task: WireTask | GroupTask;
  /** Epoch ms when the server removes the thread for good. */
  purgeAt: number;
}

export interface TrashListResponse { threads: TrashedThreadEntry[] }
export interface TrashRestoreResponse { bot?: WireBot; group?: WireGroup; task: WireTask | GroupTask }
export interface TrashPermanentResponse { bot?: WireBot; group?: WireGroup }

export interface ThreadTrashRouteDeps {
  store: Pick<Store, "bot" | "group" | "trashedThreads" | "trashedTaskByThread" | "restoreTask" | "restoreGroupTask" | "purgeTrashedThread" | "groupTaskByThread" | "taskByThread">;
  visibleFor(auth: RequestAuth): VisibleSet;
  /** Why this session may not change this conversation; null when it may. The same rule as a delete. */
  cloudThreadRefusal(auth: RequestAuth, threadId: string): string | null;
  publicBot(bot: BotRecord): WireBot;
  wireTask(task: TaskRecord, botModel: ModelSelection): WireTask;
  groupState(group: GroupRecord, auth: RequestAuth): WireGroup;
}

function wireGroupTask(task: GroupTask): GroupTask {
  const { purgingAt: _purgingAt, purgeUploads: _purgeUploads, purgeSessions: _purgeSessions, ...wire } = task;
  return wire;
}

const LIST = /^\/api\/trash$/;
const ACTION = /^\/api\/(bots|groups)\/([\w-]+)\/tasks\/([\w-]+)\/(restore|permanent)$/;

/** GET /api/trash, POST …/tasks/:thread/restore and DELETE …/tasks/:thread/permanent, for bots and for rooms.
 * A bot never reaches these: a loopback caller of service trust is refused. */
export function createThreadTrashRoutes(deps: ThreadTrashRouteDeps): RouteHandler {
  const { store } = deps;
  const refusedForBots = (auth: RequestAuth) => auth.kind === "loopback" && auth.trust === "service";
  const mayAct = (visible: VisibleSet, auth: RequestAuth, kind: "bots" | "groups", ownerId: string, threadId: string): boolean =>
    (kind === "bots" ? visible.bot(ownerId) : visible.group(ownerId)) && visible.thread(threadId) && deps.cloudThreadRefusal(auth, threadId) === null;

  return async ({ res, path, method, auth, json }) => {
    if (LIST.test(path)) {
      if (method !== "GET") return json(res, 405, { error: "method not allowed" });
      if (refusedForBots(auth)) return json(res, 403, { error: "not allowed" });
      const visible = deps.visibleFor(auth);
      const threads: TrashedThreadEntry[] = [];
      for (const { owner, task } of store.trashedThreads()) {
        const kind = owner.kind === "bot" ? "bots" : "groups";
        if (!mayAct(visible, auth, kind, owner.id, task.threadId)) continue;
        const record = owner.kind === "bot" ? store.bot(owner.id) : store.group(owner.id);
        if (!record) continue;
        threads.push({
          kind: owner.kind === "bot" ? "bot" : "room", ownerId: owner.id, ownerName: record.name,
          task: owner.kind === "bot" ? deps.wireTask(task as TaskRecord, (record as BotRecord).modelSelection) : wireGroupTask(task as GroupTask),
          purgeAt: purgeAtOf(task.trashedAt),
        });
      }
      threads.sort((a, b) => (b.task.trashedAt ?? 0) - (a.task.trashedAt ?? 0));
      return json(res, 200, { threads } satisfies TrashListResponse);
    }

    const m = path.match(ACTION);
    if (!m) return PASS;
    const [, kind, ownerId, threadId, action] = m as unknown as [string, "bots" | "groups", string, string, "restore" | "permanent"];
    if (action === "restore" ? method !== "POST" : method !== "DELETE") return json(res, 405, { error: "method not allowed" });
    if (refusedForBots(auth)) return json(res, 403, { error: "not allowed" });
    const bot = kind === "bots" ? store.bot(ownerId) : undefined;
    const group = kind === "groups" ? store.group(ownerId) : undefined;
    const trashed = bot ? store.trashedTaskByThread(bot.id, threadId) : group?.tasks?.find((task) => task.threadId === threadId && task.trashedAt !== undefined);
    if ((!bot && !group) || group?.dm || !trashed) return json(res, 404, { error: "no such thread in the Trash" });
    const visible = deps.visibleFor(auth);
    if (!visible.thread(threadId) || !(bot ? visible.bot(bot.id) : visible.group(group!.id))) return json(res, 404, { error: "no such thread in the Trash" });
    const notYours = deps.cloudThreadRefusal(auth, threadId);
    if (notYours) return json(res, 403, { error: notYours });

    if (action === "restore") {
      if (bot) {
        if (!store.restoreTask(bot.id, threadId)) return json(res, 409, { error: "this thread is being removed" });
        const fresh = store.bot(bot.id)!;
        return json(res, 200, { bot: deps.publicBot(fresh), task: deps.wireTask(store.taskByThread(bot.id, threadId)!, fresh.modelSelection) } satisfies TrashRestoreResponse);
      }
      if (!store.restoreGroupTask(group!.id, threadId)) return json(res, 409, { error: "this thread is being removed" });
      return json(res, 200, { group: deps.groupState(store.group(group!.id)!, auth), task: store.groupTaskByThread(group!.id, threadId)! } satisfies TrashRestoreResponse);
    }

    if (!store.purgeTrashedThread(bot ? { kind: "bot", id: bot.id } : { kind: "group", id: group!.id }, threadId)) return json(res, 409, { error: "removal not finished" });
    return json(res, 200, (bot ? { bot: deps.publicBot(store.bot(bot.id)!) } : { group: deps.groupState(store.group(group!.id)!, auth) }) satisfies TrashPermanentResponse);
  };
}
