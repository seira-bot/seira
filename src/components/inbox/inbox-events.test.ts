import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InboxRow, InboxView } from "../../../shared/inbox";
import type { Notification, NotificationLogEntry, NotifyKind } from "../../../shared/notification";
import type { NeedsYouItem } from "../../../shared/today";
import { DATA_DIR } from "../../../server/config";
import { createPlaceInbox } from "../../../server/host/place-inbox";
import { closeMessageDb, openCardRows } from "../../../server/message-db";
import { buildNotification } from "../../../server/notify";
import type { RequestAuth } from "../../../server/request-auth";
import { Store } from "../../../server/store";
import { infoBots, postNotificationRead, unlistedEvents, withEvents } from "./inbox-events";

const AT = Date.now();
let seq = 0;
const entry = (kind: NotifyKind, over: Partial<NotificationLogEntry> = {}): NotificationLogEntry =>
  ({ id: `event-${++seq}`, at: AT, read: false, kind, botId: "eli", botName: "Eli", threadId: "eli-main", title: "Eli finished", body: "The table is ready.", ...over });
const row = (over: Partial<InboxRow> = {}): InboxRow => ({
  id: "line", kind: "message", tab: "info", from: { name: "Eli", botId: "eli" }, origin: { botId: "eli", threadId: "eli-main", title: "Pricing" }, text: "The table is ready.", at: AT, unread: true, ...over,
});
const view = (rows: InboxRow[], threadId: string | null = null): InboxView => ({ botId: threadId && "chief", threadId, rows, anchor: null });
const ids = (entries: NotificationLogEntry[]) => entries.map((one) => one.id);

describe("events the Inbox does not list yet", () => {
  let dataDir: string;
  beforeEach(() => {
    closeMessageDb();
    rmSync(DATA_DIR, { recursive: true, force: true });
    dataDir = mkdtempSync(join(tmpdir(), "inbox-events-"));
  });
  afterEach(() => { closeMessageDb(); rmSync(dataDir, { recursive: true, force: true }); vi.unstubAllGlobals(); });

  it("leaves out each event that the server filed as a line, and keeps every other one", () => {
    const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
    const eli = store.createBot({ name: "Eli" });
    const feed: NotificationLogEntry[] = [];
    const log = (notification: Notification) => { const one = { ...notification, id: `event-${++seq}`, at: Date.now(), read: false }; feed.unshift(one); return one.id; };
    const inbox = createPlaceInbox({
      dataDir, store, openCards: openCardRows, live: () => true, viewer: () => ({ kind: "owner" }), sees: () => true, mayAnswer: () => true,
      guestOf: () => null, guestName: () => undefined, handedBy: () => null, send: log,
    });
    const notify = (kind: NotifyKind, threadId: string, detail: string, how?: { routine?: boolean }, requestId?: string) =>
      log(inbox.route(buildNotification(kind, eli, threadId, detail, requestId ? { requestId } : undefined)!, how));
    const [daily, broken, launch, pricing] = ["Daily", "Broken", "Launch", "Pricing"].map((title) => store.createTask(eli.id, title, false)!.threadId);

    inbox.message(eli.id, pricing!, `The launch\nmoved to **Friday**. ${"Can you check the numbers before then? ".repeat(8)}`);
    notify("done", daily!, "**3 new leads**, one reply waiting.", { routine: true });
    notify("routine-failed", broken!, "The sheet did not load.", { routine: true });
    store.appendMessage(launch!, { role: "bot", kind: "options", card: { title: "Eli asks", subtitle: "Which page?", options: ["Home", "Pricing"], requestType: "question", requestId: "q1" } });
    notify("question", launch!, "Which page?", undefined, "q1");
    const own = notify("done", pricing!, "Told you in the Inbox.");

    const listed = inbox.view({ kind: "loopback", scopes: ["admin", "client"] } as RequestAuth);
    expect(listed.rows.map((one) => one.kind).sort()).toEqual(["ask", "message", "notice", "result"]);
    expect(feed).toHaveLength(5);
    expect(ids(unlistedEvents(feed, listed, null))).toEqual([own]);
  });

  it("leaves out a line marked done that the server still lists", () => {
    expect(unlistedEvents([entry("mention")], view([row({ tab: "done" })]), null)).toEqual([]);
  });

  it("finds a team member's line by their inbox conversation, with their assistant's answer or a card's request", () => {
    const line = row({ id: "from-cleo", from: { name: "Cleo", email: "cleo@acme.test" }, origin: undefined, text: "Is Friday fine?" });
    const card = row({ id: "copy", kind: "ask", tab: "needs-you", text: "Run: ls", card: { title: "Approval", subtitle: "ls", options: [], requestId: "r1", tool: "Bash" } });
    const answered = entry("mention", { threadId: "inbox", body: "Is Friday fine? → Yes, all day.", at: AT + 60_000 });
    const asked = entry("approval", { threadId: "inbox", body: "ls", requestId: "r1" });
    const chat = entry("done", { threadId: "inbox", body: "Here is your day." });
    expect(ids(unlistedEvents([answered, asked, chat], view([line, card], "inbox"), null))).toEqual([chat.id]);
  });

  it("leaves out an ask stored without its request while its card waits", () => {
    const card = row({ id: "card", kind: "ask", tab: "needs-you", text: "rm -rf ./build", card: { title: "Approval", subtitle: "rm -rf ./build", options: [], requestId: "r1", tool: "Bash" } });
    const before = entry("approval", { body: "Bash", at: AT - 60 * 60_000 }), now = entry("approval", { body: "Bash" });
    expect(ids(unlistedEvents([now, before], view([card]), null))).toEqual([before.id]);
  });

  it("claims no event from long before or after its line", () => {
    const far = entry("mention", { at: AT - 20 * 60_000 });
    expect(ids(unlistedEvents([far], view([row()]), null))).toEqual([far.id]);
  });

  it("knows a password card by its own id, and leaves another ask of the same conversation listed", () => {
    const secret = row({ id: "card", kind: "ask", tab: "needs-you", text: "API key", at: AT - 60 * 60_000 });
    const own = entry("secret", { body: "For the report", requestId: "card" });
    expect(unlistedEvents([own], view([secret]), null)).toEqual([]);
    const recent = row({ ...secret, at: AT }), other = entry("question", { body: "Which page?", requestId: "other" });
    expect(ids(unlistedEvents([other], view([recent]), null))).toEqual([other.id]);
  });

  const waits = (over: Partial<Extract<NeedsYouItem, { kind: "question" }>> = {}): NeedsYouItem => ({ kind: "question", id: "ask", at: AT, botId: "eli", threadId: "eli-main", text: "Which page?", ...over });
  const readMarks = (entries: NotificationLogEntry[], inbox: InboxView | null, needs: NeedsYouItem[] | null) => unlistedEvents(entries, inbox, needs).map((one) => one.read);

  it("shows an ask that no longer waits as read, once the Inbox and what needs the person are known", () => {
    const asked = entry("question", { requestId: "answered" });
    expect(readMarks([asked], view([]), [])).toEqual([true]);
    expect(readMarks([asked], view([]), [waits({ threadId: "elsewhere" })])).toEqual([true]);
    expect(readMarks([asked], view([]), null)).toEqual([false]);
    expect(readMarks([asked], null, [])).toEqual([false]);
  });

  it("keeps a second open ask unread while its conversation waits on the person", () => {
    const first = entry("question", { requestId: "first", at: AT - 60_000 }), second = entry("approval", { requestId: "second" });
    const left = unlistedEvents([second, first], view([]), [waits()]);
    expect(left).toEqual([first]);
    expect(left[0]!.read).toBe(false);
  });

  it("shows an answered ask as read when only failed work is left in its conversation", () => {
    const failed: NeedsYouItem = { kind: "failed-run", id: "run", at: AT, botId: "eli", routineId: "weekly", threadId: "eli-main", text: "Weekly report" };
    expect(readMarks([entry("question", { requestId: "answered" })], view([]), [failed])).toEqual([true]);
  });

  it("keeps an event unread when it is no ask, or an ask stored without its request", () => {
    expect(readMarks([entry("done", { requestId: "answered" }), entry("question")], view([]), [])).toEqual([false, false]);
  });

  it("claims one event for one line: the same words sent again, elsewhere or cut short by chance stay", () => {
    const same = entry("mention"), again = entry("mention", { at: AT + 5 * 60_000 }), elsewhere = entry("done", { threadId: "other" }), longer = entry("done", { body: "The table is ready. Two rows are new." });
    expect(ids(unlistedEvents([same, again, elsewhere, longer], view([row()]), null))).toEqual([again.id, elsewhere.id, longer.id]);
  });

  it("leaves out a failure that the Inbox already lists as something to fix", () => {
    const failed: NeedsYouItem = { kind: "failed-run", id: "run", at: AT + 30_000, botId: "eli", routineId: "weekly", threadId: "run-1", text: "Weekly report", error: "Sheet not found" };
    const older = entry("routine-failed", { threadId: "run-1", at: AT - 60_000 }), told = entry("routine-failed", { threadId: "run-1" }), done = entry("done", { threadId: "run-1" });
    expect(ids(unlistedEvents([done, told, older], view([]), [failed]))).toEqual([done.id, older.id]);
    const question: NeedsYouItem = { kind: "question", id: "ask", at: AT, botId: "eli", threadId: "run-1", text: "Which sheet?" } as NeedsYouItem;
    const asked = entry("question", { threadId: "run-1", at: AT - 60_000 });
    expect(ids(unlistedEvents([told, asked], view([]), [question]))).toEqual([told.id]);
  });
});

it("merges events into the news, newest first, and names each bot once", () => {
  const news = row({ at: AT - 2 });
  const first = entry("done", { at: AT - 1 }), last = entry("done", { at: AT - 3, botId: "ava", botName: "Ava" });
  expect(withEvents([{ kind: "row", row: news }], [first, last]).map((item) => (item.kind === "event" ? item.entry.id : item.kind === "row" && item.row.id))).toEqual([first.id, "line", last.id]);
  expect(infoBots([news, row({ from: { name: "Cleo", email: "cleo@acme.test" } })], [first, last])).toEqual([{ id: "ava", name: "Ava" }, { id: "eli", name: "Eli" }]);
});

describe("postNotificationRead", () => {
  afterEach(() => vi.unstubAllGlobals());
  const reply = (ok: boolean, body: unknown = {}) => ({ ok, json: async () => body });

  it("does nothing more when the server accepts the request", async () => {
    const fetchMock = vi.fn().mockResolvedValue(reply(true));
    vi.stubGlobal("fetch", fetchMock);
    const dispatch = vi.fn();
    await postNotificationRead("/api/notifications/read-all", dispatch);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("reloads the feed from the server after an HTTP or a network error, and stays quiet if that fails too", async () => {
    const feed = [{ id: "n1" }];
    const dispatch = vi.fn();
    for (const failure of [vi.fn().mockResolvedValueOnce(reply(false)), vi.fn().mockRejectedValueOnce(new Error("down"))]) {
      vi.stubGlobal("fetch", failure.mockResolvedValueOnce(reply(true, { notifications: feed })));
      await postNotificationRead("/api/notifications/n1/read", dispatch);
      expect(dispatch).toHaveBeenCalledWith({ type: "notificationsHydrated", notifications: feed });
      dispatch.mockClear();
    }
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("down")));
    await expect(postNotificationRead("/api/notifications/n1/read", dispatch)).resolves.toBeUndefined();
    expect(dispatch).not.toHaveBeenCalled();
  });
});
