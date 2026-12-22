import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";
import type { BotRecord, GroupRecord, GroupTaskRecord } from "../store.ts";
import { createBotSettingsRoutes, type BotSettingsRouteDeps } from "./bot-settings.ts";
import { createChannelRoutes, type ChannelRouteDeps } from "./channels.ts";

function callRoute(
  handler: (ctx: any) => Promise<unknown>,
  method: string,
  path: string,
  body: unknown = {},
) {
  let status = 0;
  let answer: any;
  const res = {} as ServerResponse;
  const req = { headers: {} } as IncomingMessage;
  const json = (_res: ServerResponse, code: number, payload: unknown) => {
    status = code;
    answer = payload;
    return payload;
  };
  return handler({
    req,
    res,
    url: new URL(`http://127.0.0.1${path}`),
    path,
    method,
    auth: { kind: "loopback" },
    json,
    readBody: async () => body,
  }).then(() => ({ status, body: answer }));
}

describe("per-thread mark unread and room task snooze routes", () => {
  it("POST /api/bots/:id/read marks one thread unread and rejects non-boolean unread", async () => {
    const task = { threadId: "t-1", unread: false };
    const bot = { id: "bot-1", threadId: "t-1", unread: false } as unknown as BotRecord;
    const broadcasts: Array<Record<string, unknown>> = [];
    const patchTask = vi.fn((_botId: string, _threadId: string, patch: { unread?: boolean }) => {
      task.unread = Boolean(patch.unread);
      bot.unread = Boolean(patch.unread);
      return task;
    });
    const threadRead = vi.fn();
    const handler = createBotSettingsRoutes({
      store: {
        bot: () => bot,
        taskByThread: () => task,
        patchTask,
      },
      broadcast: (payload: Record<string, unknown>) => broadcasts.push(payload),
      notificationListed: () => true,
      wireBot: (record: BotRecord) => ({ ...record }),
      requestedTaskBot: () => bot,
      readCursor: () => ({}),
      routines: () => null,
      threadRead,
    } as unknown as BotSettingsRouteDeps);

    const bad = await callRoute(handler, "POST", "/api/bots/bot-1/read", { threadId: "t-1", unread: "yes" });
    expect(bad).toEqual({ status: 400, body: { error: "unread must be a boolean" } });
    expect(patchTask).not.toHaveBeenCalled();

    const ok = await callRoute(handler, "POST", "/api/bots/bot-1/read", { threadId: "t-1", unread: true });
    expect(ok.status).toBe(200);
    expect(ok.body.bot.unread).toBe(true);
    expect(patchTask).toHaveBeenCalledWith("bot-1", "t-1", { unread: true });
    expect(broadcasts).toEqual([{ kind: "bot", bot: expect.objectContaining({ id: "bot-1", unread: true }) }]);
    expect(threadRead).not.toHaveBeenCalled();
  });

  it("POST /api/groups/:id/read marks a group thread or DM room unread and rejects non-boolean unread", async () => {
    const groupTask = { threadId: "gt-1", title: "Plan", createdAt: 1, unread: false } as GroupTaskRecord;
    const room = { id: "g-1", threadId: "gt-1", name: "Launch", dm: false, unread: false, tasks: [groupTask] } as unknown as GroupRecord;
    const dmRoom = { id: "dm-1", threadId: "dt-1", name: "DM", dm: true, unread: false } as unknown as GroupRecord;
    const broadcasts: Array<Record<string, unknown>> = [];
    const markGroupThreadUnread = vi.fn((_id: string, _threadId: string, unread: boolean) => {
      groupTask.unread = unread;
      return { ...room, unread };
    });
    const patchGroup = vi.fn((_id: string, patch: { unread?: boolean }) => {
      dmRoom.unread = Boolean(patch.unread);
      return { ...dmRoom };
    });
    const threadRead = vi.fn();

    const handler = createChannelRoutes({
      store: {
        group: (id: string) => (id === "g-1" ? room : id === "dm-1" ? dmRoom : undefined),
        groupTaskByThread: (id: string, tid: string) => (id === "g-1" && tid === "gt-1" ? groupTask : undefined),
        markGroupThreadUnread,
        patchGroup,
      },
      broadcast: (payload: Record<string, unknown>) => broadcasts.push(payload),
      notificationListed: () => true,
      publicGroupState: (record: GroupRecord) => ({ ...record }),
      readCursor: () => ({}),
      routines: () => null,
      threadRead,
    } as unknown as ChannelRouteDeps);

    const bad = await callRoute(handler, "POST", "/api/groups/g-1/read", { threadId: "gt-1", unread: 1 });
    expect(bad).toEqual({ status: 400, body: { error: "unread must be a boolean" } });

    const okGroup = await callRoute(handler, "POST", "/api/groups/g-1/read", { threadId: "gt-1", unread: true });
    expect(okGroup.status).toBe(200);
    expect(markGroupThreadUnread).toHaveBeenCalledWith("g-1", "gt-1", true);
    expect(okGroup.body.group.unread).toBe(true);

    const okDm = await callRoute(handler, "POST", "/api/groups/dm-1/read", { threadId: "dt-1", unread: true });
    expect(okDm.status).toBe(200);
    expect(patchGroup).toHaveBeenCalledWith("dm-1", { unread: true });
    expect(okDm.body.group.unread).toBe(true);
    expect(broadcasts).toHaveLength(2);
    expect(threadRead).not.toHaveBeenCalled();
  });

  it("PATCH /api/groups/:id/tasks/:threadId snoozes with a positive timestamp, wakes with null, and rejects 0 or invalid values", async () => {
    const groupTask = { threadId: "gt-1", title: "Plan", createdAt: 1 } as GroupTaskRecord;
    const room = { id: "g-1", threadId: "gt-1", name: "Launch", dm: false, tasks: [groupTask] } as unknown as GroupRecord;
    const patchGroupTask = vi.fn((_id: string, _tid: string, patch: { snoozedUntil?: number | null }) => {
      if (patch.snoozedUntil === null) delete groupTask.snoozedUntil;
      else if (patch.snoozedUntil !== undefined) groupTask.snoozedUntil = patch.snoozedUntil;
      return { ...groupTask };
    });

    const handler = createChannelRoutes({
      store: {
        group: (id: string) => (id === "g-1" ? room : undefined),
        groupTaskByThread: (id: string, tid: string) => (id === "g-1" && tid === "gt-1" ? groupTask : undefined),
        patchGroupTask,
      },
      broadcast: () => {},
      notificationListed: () => true,
      publicGroupState: (record: GroupRecord) => ({ ...record }),
      cloudThreadRefusal: () => null,
      routines: () => null,
      groupThreadIsWorking: () => false,
    } as unknown as ChannelRouteDeps);

    const zero = await callRoute(handler, "PATCH", "/api/groups/g-1/tasks/gt-1", { snoozedUntil: 0 });
    expect(zero).toEqual({ status: 400, body: { error: "snoozedUntil must be a positive timestamp, or null to wake now" } });

    const invalid = await callRoute(handler, "PATCH", "/api/groups/g-1/tasks/gt-1", { snoozedUntil: "tomorrow" });
    expect(invalid).toEqual({ status: 400, body: { error: "snoozedUntil must be a positive timestamp, or null to wake now" } });

    const until = Date.now() + 86_400_000;
    const snoozed = await callRoute(handler, "PATCH", "/api/groups/g-1/tasks/gt-1", { snoozedUntil: until });
    expect(snoozed.status).toBe(200);
    expect(snoozed.body.task.snoozedUntil).toBe(until);
    expect(patchGroupTask).toHaveBeenCalledWith("g-1", "gt-1", { snoozedUntil: until });

    const woken = await callRoute(handler, "PATCH", "/api/groups/g-1/tasks/gt-1", { snoozedUntil: null });
    expect(woken.status).toBe(200);
    expect(woken.body.task.snoozedUntil).toBeUndefined();
    expect(patchGroupTask).toHaveBeenCalledWith("g-1", "gt-1", { snoozedUntil: null });
  });
});
