import { rmSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { CUSTOM_SECRET_TARGET } from "../../shared/credential-request.ts";
import type { Notification } from "../../shared/notification.ts";
import type { OptionCardData, SecretRequestCardData } from "../../shared/wire.ts";
import { DATA_DIR } from "../config.ts";
import { logNotification, markNotificationLogRead, recentNotificationLog, unreadAskEntries } from "../message-db.ts";
import { Store, type Message } from "../store.ts";
import { createSettledAsks } from "./settled-asks.ts";

const APPROVAL: OptionCardData = { title: "Approval needed", subtitle: "echo hi", options: ["Allow", "Deny"], requestType: "permission", tool: "Bash" };
const QUESTION: OptionCardData = { title: "Your bot has a question", subtitle: "Which one?", options: [], requestType: "question" };
const SECRET: SecretRequestCardData = { target: CUSTOM_SECRET_TARGET, label: "Mailbox password", description: "", placeholder: "", helpUrl: "", requestKey: "k", delivery: "ref" };

function fixture({ follow = true } = {}) {
  const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
  const broadcast = vi.fn();
  const begin = () => createSettledAsks({ store, unread: unreadAskEntries, markRead: markNotificationLogRead, broadcast });
  if (follow) begin();
  const bot = store.createBot({ name: "Postie" });
  const newThread = (title: string) => store.createTask(bot.id, title, false)!.threadId;
  const thread = newThread("Work");
  const notified = (kind: Notification["kind"], threadId: string, requestId: string | undefined, extra: Partial<Notification> = {}, asked?: { threadId: string; requestId: string }) =>
    logNotification({ kind, botId: bot.id, botName: bot.name, threadId, title: "Postie", body: "x", ...(requestId ? { requestId } : {}), ...extra }, {}, asked).id;
  const ask = (requestId: string, card: OptionCardData = APPROVAL, threadId = thread) => {
    const message = store.appendMessage(threadId, { role: "bot", kind: "options", card: { ...card, requestId } });
    const id = notified(card.tool ? "approval" : "question", threadId, requestId);
    return { id, settle: (patch: Partial<OptionCardData>) => store.patchMessage(threadId, message.id, { card: { ...card, requestId, ...patch } }) };
  };
  const unread = () => recentNotificationLog().filter((entry) => !entry.read).map((entry) => entry.id).sort();
  return { store, broadcast, begin, bot, thread, newThread, notified, ask, unread };
}

describe("an ask that waits on nobody any more", () => {
  beforeEach(() => rmSync(DATA_DIR, { recursive: true, force: true }));

  it.each<[string, Partial<OptionCardData>]>([
    ["allowed", { answered: "allow" }],
    ["denied", { answered: "deny" }],
    ["stopped with its turn", { answered: "unavailable", dismissed: true }],
    ["timed out", { answered: "deny", dismissed: true, expired: true }],
  ])("is read once it was %s, and every open app hears it", (_name, patch) => {
    const { ask, unread, broadcast, thread } = fixture();
    const { id, settle } = ask("r1");
    expect(unread()).toEqual([id]);
    settle(patch);
    expect(unread()).toEqual([]);
    expect(broadcast).toHaveBeenCalledExactlyOnceWith({ kind: "notifications.read", threadId: thread, ids: [id] });
  });

  it("leaves another request of the conversation, and other news, unread", () => {
    const { ask, unread, notified, thread, newThread } = fixture();
    const first = ask("r1");
    const second = ask("r2");
    const elsewhere = ask("r1", APPROVAL, newThread("Other"));
    const done = notified("done", thread, undefined);
    first.settle({ answered: "allow" });
    expect(unread()).toEqual([second.id, elsewhere.id, done].sort());
  });

  it("keeps a question unread while its card stays open, and reads every entry about it once answered", () => {
    const { ask, unread, notified, thread } = fixture();
    const question = ask("q1", QUESTION);
    const reminder = notified("question", thread, "q1");
    question.settle({ subtitle: "Which one, then?" });
    expect(unread()).toEqual([question.id, reminder].sort());
    question.settle({ answered: "answer" });
    expect(unread()).toEqual([]);
  });

  it("follows a password card, which its notification names by message", () => {
    const { store, thread, notified, unread } = fixture();
    const card = store.appendMessage(thread, { role: "bot", kind: "secret", text: "enter it", secret: SECRET });
    const id = notified("secret", thread, card.id);
    store.patchMessage(thread, card.id, { secret: { ...SECRET, reason: "To read the mail." } });
    expect(unread()).toEqual([id]);
    store.patchMessage(thread, card.id, { secret: { ...SECRET, provided: true } });
    expect(unread()).toEqual([]);
  });

  it("reads a routine's ask in the chat it reports to, and never tells a client of the other conversation", () => {
    const { store, thread, newThread, notified, unread, broadcast } = fixture();
    const run = newThread("Run");
    const card = store.appendMessage(run, { role: "bot", kind: "options", card: { ...APPROVAL, requestId: "r1" } });
    const id = notified("approval", thread, undefined, {}, { threadId: run, requestId: "r1" });
    expect(Object.keys(recentNotificationLog()[0]!)).not.toContain("requestId");
    expect(JSON.stringify(recentNotificationLog())).not.toContain(run);
    store.patchMessage(run, card.id, { card: { ...APPROVAL, requestId: "r1", answered: "allow" } });
    expect(unread()).toEqual([]);
    expect(broadcast).toHaveBeenCalledExactlyOnceWith({ kind: "notifications.read", threadId: thread, ids: [id] });
  });

  it("tells only the person an entry is for, and reads it for whoever reads the feed", () => {
    const { store, thread, notified, broadcast } = fixture();
    const card = store.appendMessage(thread, { role: "bot", kind: "options", card: { ...APPROVAL, requestId: "r1" } });
    const id = notified("approval", thread, "r1", { forPerson: "p_ada" });
    store.patchMessage(thread, card.id, { card: { ...APPROVAL, requestId: "r1", answered: "deny" } });
    expect(broadcast).toHaveBeenCalledExactlyOnceWith({ kind: "notifications.read", threadId: thread, ids: [id] }, { person: "p_ada" });
    expect(recentNotificationLog(undefined, "p_ada")[0]).toMatchObject({ id, read: true });
  });

  it("keeps waiting while a computer is turning on, which can fail and ask again", () => {
    const { ask, unread } = fixture();
    const computerAsk = { need: "screen", reason: "paused", device: "PC" } as const;
    const { id, settle } = ask("r1");
    settle({ answered: "allow", computerAsk: { ...computerAsk, state: "turning-on" } });
    settle({ computerAsk: { ...computerAsk, state: "failed" } });
    expect(unread()).toEqual([id]);
    settle({ answered: "allow", computerAsk: { ...computerAsk, state: "turning-on" } });
    expect(unread()).toEqual([id]);
    settle({ answered: "allow", computerAsk: { ...computerAsk, state: "on" } });
    expect(unread()).toEqual([]);
  });

  it("follows a sign-in and an app to connect", () => {
    const { store, thread, notified, unread } = fixture();
    const signIn = { url: "https://example.com", site: "example.com", place: "browser", reason: "Behind a login.", status: "waiting" } as unknown as NonNullable<Message["signIn"]>;
    const connector = { label: "Mail", description: "", status: "disconnected", resumeKey: "k" } as unknown as NonNullable<Message["connector"]>;
    const site = store.appendMessage(thread, { role: "bot", kind: "signin", signIn });
    const app = store.appendMessage(thread, { role: "bot", kind: "connector", connector });
    const first = notified("sign-in", thread, site.id);
    const second = notified("sign-in", thread, app.id);
    store.patchMessage(thread, site.id, { signIn: { ...signIn } });
    store.patchMessage(thread, app.id, { connector: { ...connector } });
    expect(unread()).toEqual([first, second].sort());
    store.patchMessage(thread, site.id, { signIn: { ...signIn, resumed: true } });
    expect(unread()).toEqual([second]);
    store.patchMessage(thread, app.id, { connector: { ...connector, status: "connected" } });
    expect(unread()).toEqual([]);
  });

  it("keeps an inbox's copy of a card that is still open, and tells each person of their own entries", () => {
    const { store, thread, notified, unread, broadcast } = fixture();
    const inbox = { kind: "ask", from: { name: "Postie" } } as Message["inbox"];
    const card = { ...APPROVAL, requestId: "r1" };
    const copy = store.appendMessage(thread, { role: "bot", kind: "options", card, inbox });
    const ada = notified("approval", thread, "r1", { forPerson: "p_ada" });
    const bob = notified("approval", thread, "r1", { forPerson: "p_bob" });
    store.patchMessage(thread, copy.id, { card: { ...card, subtitle: "echo hello" } });
    expect(unread()).toEqual([ada, bob].sort());
    store.patchMessage(thread, copy.id, { card: { ...card, answered: "allow" } });
    expect(broadcast.mock.calls).toEqual(expect.arrayContaining([
      [{ kind: "notifications.read", threadId: thread, ids: [ada] }, { person: "p_ada" }],
      [{ kind: "notifications.read", threadId: thread, ids: [bob] }, { person: "p_bob" }],
    ]));
    expect(broadcast).toHaveBeenCalledTimes(2);
  });

  it("is read when the conversation that asked is deleted for good", () => {
    const { store, bot, thread, newThread, notified, unread } = fixture();
    const run = newThread("Run");
    store.appendMessage(run, { role: "bot", kind: "options", card: { ...APPROVAL, requestId: "r1" } });
    notified("approval", thread, undefined, {}, { threadId: run, requestId: "r1" });
    store.deleteTasks(bot.id, [run]);
    expect(unread()).toEqual([]);
  });

  it("does not stop a start when the feed cannot be read", () => {
    const { store } = fixture({ follow: false });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const asks = createSettledAsks({ store, unread: () => { throw new Error("disk"); }, markRead: () => {}, broadcast: () => {} });
    expect(() => asks.boot()).not.toThrow();
    expect(log).toHaveBeenCalledOnce();
    log.mockRestore();
  });

  it("is read when its conversation goes to the Trash", () => {
    const { store, bot, thread, ask, unread } = fixture();
    ask("q1", QUESTION);
    store.trashTasks(bot.id, [thread]);
    expect(unread()).toEqual([]);
  });

  it("reads at the start what settled earlier, and keeps what still waits or is not known", () => {
    const { store, bot, thread, newThread, notified, ask, unread, begin, broadcast } = fixture({ follow: false });
    ask("r1").settle({ answered: "allow" });
    const open = ask("r2");
    const unknown = notified("approval", thread, "gone");
    const trashed = newThread("Old");
    ask("r3", APPROVAL, trashed);
    store.trashTasks(bot.id, [trashed]);
    expect(unread()).toHaveLength(4);
    const asks = begin();
    asks.boot();
    expect(unread()).toEqual([open.id, unknown].sort());
    broadcast.mockClear();
    asks.boot();
    expect(broadcast).not.toHaveBeenCalled();
  });
});
