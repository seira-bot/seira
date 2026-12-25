// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { WhatsAppChatsTab } from "@/components/WhatsAppChats";
import type { WhatsAppChatRecord, WhatsAppMessageRecord } from "../../shared/whatsapp-chats";
import { setLocale } from "./i18n";
import { setInterfaceMode } from "./interface-mode";
import { useWhatsAppChats, WHATSAPP_CHATS_POLL_MS, whatsappMessageView } from "./whatsapp-chats";

const BOTS = [{ id: "b1", name: "Kiri" }, { id: "b2", name: "Rhea" }];
const HANDLERS = [{ id: "b1", name: "Kiri", kind: "bot" as const }, { id: "b2", name: "Rhea", kind: "bot" as const }, { id: "Sales", name: "Sales", kind: "department" as const }];
const NUMBERS = [{ id: "n1", name: "Shop" }];
const NAMES = { bots: BOTS, number: "Shop" };
const LIST = "/api/whatsapp/numbers/n1/chats";
const NOW = 1_800_000_000_000;

let host: HTMLDivElement;
let root: Root;
let requests: { method: string; path: string; body: unknown }[];
let chats: WhatsAppChatRecord[];
let messages: Record<string, WhatsAppMessageRecord[]>;
/** What the phone does with a request for older messages. Undefined: the server does not offer it. */
let phone: (() => Promise<unknown>) | undefined;
let refusePosts: { status: number; body: unknown } | null;
let refuse: { status: number; body: unknown } | null;
let answerFile: (() => Promise<Response>) | null;

const chat = (id: string, more: Partial<WhatsAppChatRecord> = {}): WhatsAppChatRecord => ({ id, kind: "direct", phoneEnd: "0001", at: NOW, unread: 0, waiting: false, private: false, ...more });
const said = (id: string, more: Partial<WhatsAppMessageRecord> = {}): WhatsAppMessageRecord => ({ id, side: "in", phoneEnd: "0001", kind: "text", text: `words ${id}`, at: NOW, ...more });

function Probe({ number }: { number: string }) {
  const controls = useWhatsAppChats(BOTS, NUMBERS);
  return number === "" ? null : createElement(WhatsAppChatsTab, { key: number, numberId: number, controls, handlers: HANDLERS });
}
const render = (number = "n1") => act(async () => { root.render(createElement(Probe, { number })); });
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const text = () => host.textContent ?? "";
const row = (id: string) => host.querySelector<HTMLElement>(`[data-whatsapp-chat="${id}"]`);
const button = (label: string) => [...host.querySelectorAll<HTMLElement>("button")].find((node) => node.textContent === label || node.getAttribute("aria-label") === label);
const click = (node: HTMLElement | null | undefined) => act(async () => { node!.click(); });
const reads = () => requests.filter(({ method }) => method === "GET").map(({ path }) => path);

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  vi.useFakeTimers({ now: NOW });
  requests = [];
  refuse = null;
  phone = undefined;
  setInterfaceMode("advanced");
  refusePosts = null;
  answerFile = null;
  chats = [chat("c_1", { unread: 2, last: said("9"), bot: "b1" }), chat("c_2", { kind: "group", title: "Buyers", waiting: true, last: said("8", { phoneEnd: "0002" }) })];
  messages = { c_1: [said("1"), said("9")], c_2: [said("8", { phoneEnd: "0002" })] };
  vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    requests.push({ method, path, body: typeof init.body === "string" ? JSON.parse(init.body) : undefined });
    const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (refuse) return answer(refuse.status, refuse.body);
    if (refusePosts && method === "POST" && !path.endsWith("/seen")) return answer(refusePosts.status, refusePosts.body);
    const url = new URL(path, "http://localhost"), limit = Number(url.searchParams.get("limit")), filter = url.searchParams.get("filter");
    if (url.pathname.endsWith("/file")) {
      if (answerFile) return answerFile();
      return new Response("the file bytes", { status: 200, headers: { "content-disposition": `attachment; filename="photo.jpg"` } });
    }
    const id = /chats\/([^/]+)\/(?:messages|seen|private|older|answer-now|hand-to|messages\/\d+\/unsend)$/.exec(url.pathname)?.[1];
    const found = chats.find((one) => one.id === id);
    if (id !== undefined && !found) return answer(404, { error: "No such chat.", code: "no_chat" });
    if (found && url.pathname.endsWith("/private")) {
      const { on } = JSON.parse(String(init.body)) as { on: boolean };
      const { last: _last, bot: _bot, ...rest } = found;
      chats = chats.map((one) => (one.id === id ? { ...rest, private: on } : one));
      if (on) messages[id!] = [];
      return answer(200, { ok: true });
    }
    if (found && url.pathname.endsWith("/older")) return answer(200, { result: await phone!() });
    if (found && url.pathname.endsWith("/answer-now")) {
      chats = chats.map((one) => (one.id === id ? { ...one, quietUntil: undefined } : one));
      return answer(200, { ok: true });
    }
    if (found && url.pathname.endsWith("/hand-to")) {
      const to = JSON.parse(String(init.body)) as { kind: string; id: string };
      chats = chats.map((one) => (one.id === id ? { ...one, bot: to.kind === "bot" ? to.id : "b2" } : one));
      return answer(200, { ok: true });
    }
    if (found && url.pathname.endsWith("/unsend")) {
      const message = url.pathname.split("/").at(-2);
      messages[id!] = messages[id!]!.map(({ text: words, ...one }) => (one.id === message ? { ...one, deleted: true } : { ...one, text: words }));
      return answer(200, { ok: true });
    }
    if (found && method === "POST") {
      chats = chats.map((one) => (one.id === id ? { ...one, unread: 0 } : one));
      return answer(200, { ok: true });
    }
    if (found) return answer(200, { chat: found, messages: (messages[id!] ?? []).slice(-limit), more: (messages[id!] ?? []).length > limit, seen: 9, ...(phone ? { older: true } : {}) });
    const shown = chats.filter((one) => filter === "all" || (filter === "waiting" && one.waiting) || (filter === "groups" && one.kind === "group") || (filter === "channels" && one.kind === "channel"));
    return answer(200, { chats: shown.slice(0, limit), more: shown.length > limit });
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("the list", () => {
  it("shows the real chats of the number and asks for nothing when it is not on the screen", async () => {
    await render("");
    await pass(WHATSAPP_CHATS_POLL_MS * 2);
    expect(requests).toEqual([]);
    await render();
    expect(reads()).toEqual([`${LIST}?filter=all&limit=50`]);
    expect(row("c_1")?.textContent).toContain("Phone …0001");
    expect(row("c_1")?.textContent).toContain("words 9");
    expect(row("c_1")?.querySelector("[role=img]")?.getAttribute("aria-label")).toBe("Handled by Kiri");
    expect(row("c_2")?.textContent).toContain("Phone …0002: words 8");
    await render("");
    await pass(WHATSAPP_CHATS_POLL_MS * 2);
    expect(requests).toHaveLength(1);
  });

  it("waits for the first answer before it says that there are no chats", async () => {
    let done!: () => void;
    const real = fetch;
    vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => { await new Promise<void>((ready) => { done = ready; }); return real(path, init); });
    chats = [];
    await render();
    expect(host.querySelector("[role=status]")).not.toBeNull();
    expect(text()).not.toContain("No chats yet.");
    await act(async () => done());
    await pass(0);
    expect(text()).toContain("No chats yet.");
  });

  it("shows a message that comes in", async () => {
    await render();
    chats = [chat("c_3", { phoneEnd: "0003", at: NOW + 1, unread: 1, last: said("10", { text: "Hello there" }) }), ...chats];
    await pass(WHATSAPP_CHATS_POLL_MS);
    expect(host.querySelector("[data-whatsapp-chat]")?.textContent).toContain("Hello there");
  });

  it("asks the server for each chip", async () => {
    await render();
    await click(button("Waiting for you"));
    await click(button("Channels"));
    await pass(0);
    expect(reads()).toEqual(["all", "waiting", "channels"].map((filter) => `${LIST}?filter=${filter}&limit=50`));
    expect(text()).toContain("No channels yet.");
  });

  it("shows more chats, and starts again at the first page under another chip", async () => {
    chats = Array.from({ length: 120 }, (_, i) => chat(`c_${i}`, { at: NOW - i }));
    await render();
    expect(host.querySelectorAll("[data-whatsapp-chat]")).toHaveLength(50);
    await click(button("Show more chats"));
    await click(button("Show more chats"));
    expect(host.querySelectorAll("[data-whatsapp-chat]")).toHaveLength(120);
    expect(button("Show more chats")).toBeUndefined();
    await click(button("Groups"));
    expect(reads().at(-1)).toBe(`${LIST}?filter=groups&limit=50`);
  });

  it("keeps what it has when a read fails, says so, and tries again", async () => {
    await render();
    refuse = { status: 409, body: { error: "WhatsApp is not running.", code: "not_running" } };
    await pass(WHATSAPP_CHATS_POLL_MS);
    expect(host.querySelector("[role=alert]")?.textContent).toBe("Seira can't load the chats now. It keeps trying.");
    expect(row("c_1")).not.toBeNull();
    refuse = null;
    await pass(WHATSAPP_CHATS_POLL_MS);
    expect(host.querySelector("[role=alert]")).toBeNull();
  });
});

describe("an open chat", () => {
  it("shows its messages, the ones that come in, and tells the server what the person saw", async () => {
    await render();
    await click(row("c_1"));
    expect(text()).toContain("words 1");
    expect(requests.filter(({ method }) => method === "POST")).toEqual([{ method: "POST", path: `${LIST}/c_1/seen`, body: { seen: 9 } }]);
    messages.c_1!.push(said("10", { text: "One more" }));
    await pass(WHATSAPP_CHATS_POLL_MS);
    expect(text()).toContain("One more");
    expect(requests.filter(({ method }) => method === "POST")).toHaveLength(1);
    await click(button("Back to chats"));
    expect(row("c_1")?.textContent).not.toContain("unread");
  });

  it("stays open when the chip does not list the chat any more", async () => {
    await render();
    await click(button("Waiting for you"));
    await click(row("c_2"));
    chats = chats.map((one) => ({ ...one, waiting: false }));
    await pass(WHATSAPP_CHATS_POLL_MS);
    expect(host.querySelector("[data-whatsapp-chat-view=c_2]")?.textContent).toContain("words 8");
  });

  it("goes back to the list when the chat is gone", async () => {
    await render();
    await click(row("c_2"));
    chats = chats.slice(0, 1);
    await pass(WHATSAPP_CHATS_POLL_MS);
    await pass(0);
    expect(host.querySelector("[data-whatsapp-chat-view]")).toBeNull();
    expect(row("c_1")).not.toBeNull();
    expect(row("c_2")).toBeNull();
  });

  it("can be opened again when it comes back", async () => {
    await render();
    await click(row("c_2"));
    const all = chats;
    chats = chats.slice(0, 1);
    await pass(WHATSAPP_CHATS_POLL_MS);
    chats = all;
    await pass(WHATSAPP_CHATS_POLL_MS);
    await click(row("c_2"));
    expect(host.querySelector("[data-whatsapp-chat-view=c_2]")).not.toBeNull();
  });

  it("is not read while the page is hidden", async () => {
    await render();
    const hidden = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    await click(row("c_1"));
    expect(requests.filter(({ method }) => method === "POST")).toEqual([]);
    hidden.mockRestore();
    document.dispatchEvent(new Event("visibilitychange"));
    await pass(WHATSAPP_CHATS_POLL_MS);
    expect(requests.filter(({ method }) => method === "POST")).toHaveLength(1);
  });

  it("reads as often as before after the page was hidden for long", async () => {
    await render();
    const hidden = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    await pass(600_000);
    expect(reads()).toHaveLength(1);
    hidden.mockRestore();
    document.dispatchEvent(new Event("visibilitychange"));
    await pass(0);
    expect(reads()).toHaveLength(2);
    await pass(WHATSAPP_CHATS_POLL_MS);
    expect(reads()).toHaveLength(3);
  });

  it("drops the messages at once when the chat goes to Keep private", async () => {
    await render();
    await click(row("c_1"));
    chats = [chat("c_1", { private: true })];
    messages = {};
    await pass(WHATSAPP_CHATS_POLL_MS);
    expect(text()).toContain("Seira does not save the messages of this chat.");
    expect(text()).not.toContain("words");
  });

  it("shows earlier messages", async () => {
    messages.c_1 = Array.from({ length: 70 }, (_, i) => said(String(i)));
    await render();
    await click(row("c_1"));
    expect(host.querySelectorAll("ul > li [dir=auto]")).toHaveLength(50);
    await click(button("Show earlier messages"));
    expect(host.querySelectorAll("ul > li [dir=auto]")).toHaveLength(70);
    expect(button("Show earlier messages")).toBeUndefined();
  });
});

describe("what the person does in a chat", () => {
  const banner = () => host.querySelector("[data-whatsapp-quiet]");
  const alert = () => host.querySelector("[role=alert]")?.textContent;
  const posts = () => requests.filter(({ method, path }) => method === "POST" && !path.endsWith("/seen"));
  const time = (at: number) => new Date(at).toLocaleTimeString("en", { hour: "2-digit", minute: "2-digit" });

  beforeEach(() => {
    chats = [chat("c_1", { quietUntil: NOW + 25 * 60_000, bot: "b1" })];
    messages.c_1 = [said("1"), said("2", { side: "out", bot: "b1" }), said("3", { side: "out" })];
  });
  const open = async () => {
    await render();
    await click(row("c_1"));
  };
  const unsend = async () => {
    await click(button(`Unsend the message sent at ${time(NOW)}`));
    await click(host.querySelector<HTMLElement>("[role=group][aria-label^=Unsend] button"));
  };

  it("sees until when bots are quiet, and the banner goes at that time (AC-14)", async () => {
    await open();
    expect(banner()?.textContent).toContain(`Bots stay quiet in this chat until ${time(NOW + 25 * 60_000)}.`);
    await pass(25 * 60_000 + 60);
    expect(banner()).toBeNull();
  });

  it("lets bots answer now (AC-15)", async () => {
    await open();
    await click(button("Let bots answer now"));
    expect(posts()).toEqual([{ method: "POST", path: `${LIST}/c_1/answer-now`, body: {} }]);
    expect(banner()).toBeNull();
    expect(document.activeElement).toBe(button("Back to chats"));
  });

  it("hands the chat to another bot or department, and sees who has it", async () => {
    await open();
    await click(button("Hand to…"));
    await click(button("Sales"));
    expect(text()).toContain("Handled by Rhea");
    expect(banner()).not.toBeNull();
    await click(button("Hand to…"));
    await click(button("Kiri"));
    expect(text()).toContain("Handled by Kiri");
    expect(posts()).toEqual([{ kind: "department", id: "Sales" }, { kind: "bot", id: "b1" }].map((body) => ({ method: "POST", path: `${LIST}/c_1/hand-to`, body })));
  });

  it("unsends a message of a bot, and only that one (AC-19)", async () => {
    await open();
    await unsend();
    expect(posts()).toEqual([{ method: "POST", path: `${LIST}/c_1/messages/2/unsend`, body: {} }]);
    expect(text()).toContain("This message was deleted");
    expect(text()).not.toContain("words 2");
    expect(text()).toContain("words 3");
    expect(alert()).toBeUndefined();
  });

  it.each([
    ["too_late", 409, "It's too late to unsend this message. WhatsApp allows it for about two days."],
    ["no_message", 404, "This message isn't there any more."],
    ["failed", 502, "WhatsApp didn't unsend the message. Try again."],
    ["unsure", 504, "Seira can't tell if the message is gone. Look at the chat on your phone."],
    ["not_running", 409, "WhatsApp isn't running now. Try again later."],
    ["new_code", 500, "WhatsApp didn't unsend the message. Try again."],
  ])("says why a message was not unsent: %s", async (code, status, words) => {
    await open();
    refusePosts = { status, body: { error: "No.", code } };
    await unsend();
    expect(alert()).toBe(words);
    expect(text()).toContain("words 2");
  });

  it("says why the chat stays as it is, and tries again on a click", async () => {
    await open();
    refusePosts = { status: 409, body: { error: "No.", code: "cannot" } };
    await click(button("Hand to…"));
    await click(button("Rhea"));
    expect(alert()).toBe("Rhea can't answer this chat.");
    expect(text()).toContain("Handled by Kiri");
    refusePosts = { status: 500, body: { error: "No." } };
    await click(button("Hand to…"));
    await click(button("Sales"));
    expect(alert()).toBe("Couldn't hand the chat to Sales. Try again.");
    await click(button("Let bots answer now"));
    expect(alert()).toBe("Bots still stay quiet here. Try again.");
    refusePosts = { status: 409, body: { error: "No.", code: "not_running" } };
    await click(button("Let bots answer now"));
    expect(alert()).toBe("WhatsApp isn't running now. Try again later.");
    refusePosts = null;
    await click(button("Let bots answer now"));
    expect(banner()).toBeNull();
  });
});

describe("older messages from the phone", () => {
  const OLDER = "Load older messages", TRY = "Try again";
  const asked = () => requests.filter(({ path }) => path.endsWith("/older"));
  const state = () => host.querySelector("[data-whatsapp-older]")?.getAttribute("data-whatsapp-older");
  /** The phone answers when the test says so. */
  function held() {
    const waits: ((result: string) => void)[] = [];
    phone = () => new Promise((ready) => waits.push(ready));
    return (result: string) => act(async () => { waits.shift()!(result); await vi.advanceTimersByTimeAsync(0); });
  }
  /** Each message is 100 px high in a list of 300 px. */
  function sized() {
    const list = host.querySelector("ul")!;
    Object.defineProperties(list, { scrollHeight: { get: () => list.querySelectorAll("li [dir=auto]").length * 100 }, clientHeight: { value: 300 } });
    return list;
  }

  it("are added above when the phone sends them, and the person stays at the same message", async () => {
    const go = held();
    messages.c_1 = Array.from({ length: 10 }, (_, i) => said(`${i + 20}`));
    await render();
    await click(row("c_1"));
    const list = sized();
    await pass(WHATSAPP_CHATS_POLL_MS);
    list.scrollTop = 40;
    await act(async () => void list.dispatchEvent(new Event("scroll")));
    await click(button(OLDER));
    expect(state()).toBe("loading");
    expect(host.querySelector("[data-whatsapp-older] [role=status]")?.textContent).toBe("Asking your phone for older messages…");
    await click(host.querySelector<HTMLElement>("[data-whatsapp-older] button"));
    expect(asked()).toEqual([{ method: "POST", path: `${LIST}/c_1/older`, body: {} }]);
    messages.c_1 = [...Array.from({ length: 50 }, (_, i) => said(`${i + 100}`)), ...messages.c_1!];
    await go("loaded");
    expect(reads().at(-1)).toBe(`${LIST}/c_1/messages?limit=100`);
    expect(host.querySelectorAll("ul > li [dir=auto]")).toHaveLength(60);
    expect(list.scrollTop).toBe(5_040);
    expect(state()).toBe("ready");
  });

  it("do not move a short chat that was at its end, and a new message is still followed", async () => {
    const go = held();
    await render();
    await click(row("c_1"));
    const list = sized();
    await pass(WHATSAPP_CHATS_POLL_MS);
    list.scrollTop = 0;
    await click(button(OLDER));
    messages.c_1 = [...Array.from({ length: 5 }, (_, i) => said(`${i + 100}`)), ...messages.c_1!];
    await go("loaded");
    expect(list.scrollTop).toBe(500);
    messages.c_1.push(said("200"));
    await pass(WHATSAPP_CHATS_POLL_MS);
    expect(list.scrollTop).toBe(800);
  });

  it("say that there are none", async () => {
    const go = held();
    await render();
    await click(row("c_1"));
    button(OLDER)!.focus();
    await click(button(OLDER));
    await go("none");
    expect(state()).toBe("none");
    expect(text()).toContain("Your phone has no older messages to show.");
    expect(button(OLDER)).toBeUndefined();
    expect(document.activeElement).toBe(host.querySelector("ul"));
  });

  it("leave the focus in the list when they were the last ones", async () => {
    const go = held();
    await render();
    await click(row("c_1"));
    button(OLDER)!.focus();
    await click(button(OLDER));
    phone = undefined;
    messages.c_1 = [said("100"), ...messages.c_1!];
    await go("loaded");
    expect(state()).toBeUndefined();
    expect(document.activeElement).toBe(host.querySelector("ul"));
  });

  it("keep the place of the person when they come after the page stopped waiting", async () => {
    const go = held();
    messages.c_1 = Array.from({ length: 10 }, (_, i) => said(`${i + 20}`));
    await render();
    await click(row("c_1"));
    const list = host.querySelector("ul")!;
    // The line that the phone did not answer makes the row 20 px higher.
    Object.defineProperties(list, { scrollHeight: { get: () => list.querySelectorAll("li [dir=auto]").length * 100 + (state() === "no_answer" ? 20 : 0) }, clientHeight: { value: 300 } });
    await pass(WHATSAPP_CHATS_POLL_MS);
    list.scrollTop = 40;
    await act(async () => void list.dispatchEvent(new Event("scroll")));
    await click(button(OLDER));
    await go("no_answer");
    messages.c_1 = [said("100"), ...messages.c_1!];
    await pass(WHATSAPP_CHATS_POLL_MS);
    expect(state()).toBe("no_answer");
    expect(list.scrollTop).toBe(140);
  });

  it("can be asked for again when the phone or the server did not answer", async () => {
    const go = held();
    await render();
    await click(row("c_1"));
    await click(button(OLDER));
    await go("no_answer");
    expect(host.querySelector("[data-whatsapp-older] [role=status]")?.textContent).toBe("Your phone didn't answer. Check that it is on and has internet.");
    refuse = { status: 409, body: { error: "WhatsApp is not running.", code: "not_running" } };
    await click(button(TRY));
    expect(state()).toBe("no_answer");
    refuse = null;
    await click(button(TRY));
    expect(state()).toBe("loading");
    expect(asked()).toHaveLength(3);
  });

  it("of a chat that the person left change nothing in the next one", async () => {
    const go = held();
    await render();
    await click(row("c_1"));
    await click(button(OLDER));
    await click(button("Back to chats"));
    await click(row("c_2"));
    expect(state()).toBe("ready");
    await go("none");
    expect(state()).toBe("ready");
    expect(reads().at(-1)).toBe(`${LIST}/c_2/messages?limit=50`);
  });

  it("are offered only in Advanced, after all the stored ones, and where the phone can send them", async () => {
    held();
    messages.c_1 = Array.from({ length: 70 }, (_, i) => said(String(i)));
    await render();
    await click(row("c_1"));
    expect(button(OLDER)).toBeUndefined();
    await click(button("Show earlier messages"));
    expect(button(OLDER)).toBeDefined();
    await act(async () => setInterfaceMode("simple"));
    expect(button(OLDER)).toBeUndefined();
    await act(async () => setInterfaceMode("advanced"));
    phone = undefined;
    await pass(WHATSAPP_CHATS_POLL_MS);
    expect(button(OLDER)).toBeUndefined();
  });
});

describe("a slow answer", () => {
  /** Answers wait until the test lets them go, and do not end when the page stops waiting for them. */
  function hold() {
    const real = fetch, held: { path: string; go: () => Promise<void> }[] = [];
    vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
      const answer = await real(path, init);
      await new Promise<void>((ready) => held.push({ path, go: () => act(async () => { ready(); await vi.advanceTimersByTimeAsync(0); }) }));
      return answer;
    });
    return (part: string) => held.splice(held.findIndex(({ path }) => path.includes(part)), 1)[0]!.go();
  }

  it("of another chip or another chat changes nothing", async () => {
    await render();
    const go = hold();
    await click(button("Groups"));
    await click(button("All"));
    await go("filter=all");
    await go("filter=groups");
    expect(row("c_1")).not.toBeNull();
    expect(host.querySelector("[aria-busy=true]")).toBeNull();
    await click(row("c_1"));
    await click(button("Back to chats"));
    await click(row("c_2"));
    await go("c_2/messages");
    expect(text()).toContain("words 8");
    await go("c_1/messages");
    expect(text()).toContain("words 8");
    expect(requests.filter(({ method }) => method === "POST")).toEqual([]);
  });

  it("is asked for less often", async () => {
    await render();
    const go = hold();
    await pass(WHATSAPP_CHATS_POLL_MS);
    expect(reads()).toHaveLength(2);
    await pass(500);
    await go("filter=all");
    await pass(9_000);
    expect(reads()).toHaveLength(2);
    await pass(1_000);
    expect(reads()).toHaveLength(3);
  });
});

describe("one message", () => {
  const view = (more: Partial<WhatsAppMessageRecord>) => whatsappMessageView(said("1", more), NAMES);

  it("has names in place of the digits that a mention has", () => {
    const text = "@111 @222 @333 @444 hi";
    expect(view({ text, mentions: [{ digits: "111", own: true }, { digits: "222", phoneEnd: "0002" }, { digits: "333" }] })).toMatchObject({
      text: "@Shop @…0002 @Unknown person @444 hi", mentions: ["Shop", "…0002", "Unknown person"],
    });
  });

  it("says what it is when it has no text", () => {
    const { text: _text, ...bare } = said("1");
    const body = (more: Partial<WhatsAppMessageRecord>) => whatsappMessageView({ ...bare, ...more }, NAMES);
    expect(body({ deleted: true }).body).toBe("deleted");
    expect(body({ kind: "image", viewOnce: true }).body).toBe("viewOnce");
    expect(body({ kind: "call" })).toMatchObject({ body: "missedCall" });
    expect(body({ kind: "call" })).not.toHaveProperty("author");
    expect(body({ kind: "unsupported" }).body).toBe("unreadable");
    expect(body({ kind: "document", file: { name: "list.pdf" } })).toMatchObject({ body: "text", file: { kind: "document", name: "list.pdf" } });
  });

  it("has a bot as its author, or nobody when the person wrote it", () => {
    expect(view({ side: "out", bot: "b1" }).author).toBe("Kiri");
    expect(view({ side: "out", bot: "gone" }).author).toBe("Removed bot");
    expect(view({ side: "out", phoneEnd: undefined })).not.toHaveProperty("author");
  });
});

describe("opening a file", () => {
  const FILE = `${LIST}/c_1/messages/1/file`;
  const problem = () => host.querySelector("[data-whatsapp-file-problem]")?.textContent;
  const fileButton = () => host.querySelector<HTMLElement>("[data-whatsapp-file='1']");
  const fileReads = () => requests.filter(({ path }) => path.endsWith("/file"));

  beforeEach(() => {
    messages.c_1 = [said("1", { kind: "image", file: { name: "photo.jpg" } }), said("2")];
  });
  const open = async () => {
    await render();
    await click(row("c_1"));
  };

  it("downloads a file only when opened, shows that it is downloading, and saves it with its name", async () => {
    let release!: () => void;
    answerFile = async () => {
      await new Promise<void>((ready) => { release = ready; });
      return new Response("the file bytes", {
        status: 200,
        headers: { "content-disposition": `attachment; filename="photo.jpg"; filename*=UTF-8''photo%20one.jpg` },
      });
    };
    const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:file");
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const saved: { href: string; download: string }[] = [];
    const clicked = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      saved.push({ href: this.href, download: this.download });
    });
    await open();
    expect(fileReads()).toEqual([]);
    expect(host.querySelectorAll("[data-whatsapp-file]")).toHaveLength(1);
    expect(fileButton()?.textContent).toContain("Open");
    await click(fileButton());
    expect(fileButton()?.textContent).toContain("Downloading…");
    await act(async () => { release(); });
    expect(fileReads()).toEqual([{ method: "GET", path: FILE, body: undefined }]);
    expect(create).toHaveBeenCalledTimes(1);
    expect(saved).toEqual([{ href: "blob:file", download: "photo one.jpg" }]);
    await pass(10_000);
    expect(revoke).toHaveBeenCalledWith("blob:file");
    expect(problem()).toBeUndefined();
    expect(fileButton()?.textContent).toContain("Open");
    clicked.mockRestore();
    create.mockRestore();
    revoke.mockRestore();
  });

  it.each([
    ["not_found", 404, "This file isn't on your phone any more."],
    ["no_media", 404, "This file isn't on your phone any more."],
    ["cleared", 409, "Seira can't open this file now. Try again."],
    ["not_connected", 409, "WhatsApp isn't connected. Check your phone and try again."],
    ["not_linked", 409, "WhatsApp isn't connected. Check your phone and try again."],
    ["not_running", 409, "WhatsApp isn't running now. Try again later."],
    ["closed", 409, "WhatsApp isn't running now. Try again later."],
    ["too_large", 413, "This file is too large to open."],
    ["timeout", 504, "Your phone didn't answer. Check that it is on and has internet."],
    ["failed", 502, "Seira can't open this file now. Try again."],
    ["another", 502, "Seira can't open this file now. Try again."],
  ])("says why the file did not open: %s", async (code, status, words) => {
    answerFile = async () => new Response(JSON.stringify({ error: "No.", code }), { status, headers: { "content-type": "application/json" } });
    await open();
    await click(fileButton());
    expect(problem()).toBe(words);
    expect(fileReads()).toHaveLength(1);
  });

  it("says when the request timed out or failed before an answer", async () => {
    answerFile = async () => { throw new DOMException("timed out", "TimeoutError"); };
    await open();
    await click(fileButton());
    expect(problem()).toBe("Your phone didn't answer. Check that it is on and has internet.");
    answerFile = async () => { throw new TypeError("network"); };
    await click(fileButton());
    expect(problem()).toBe("Seira can't open this file now. Try again.");
  });
});

describe("Keep private", () => {
  it("takes the messages off the screen at once, and reads the chat again", async () => {
    await render();
    await click(row("c_1"));
    expect(text()).toContain("words 1");
    await click(button("Keep private"));
    const before = reads().length;
    await click([...host.querySelectorAll<HTMLElement>("[data-whatsapp-private-ask] button")][0]);
    expect(requests.find(({ path }) => path.endsWith("/private"))).toEqual({ method: "POST", path: `${LIST}/c_1/private`, body: { on: true } });
    expect(text()).not.toContain("words");
    expect(text()).toContain("Seira does not save the messages of this chat.");
    expect(reads().length).toBe(before + 1);
    await click(button("Back to chats"));
    expect(row("c_1")?.textContent).toContain("Keep private · Bots never open this chat");
  });

  it("keeps the messages when it could not turn on", async () => {
    await render();
    await click(row("c_1"));
    await click(button("Keep private"));
    refuse = { status: 500, body: { error: "No.", code: "failed" } };
    await click([...host.querySelectorAll<HTMLElement>("[data-whatsapp-private-ask] button")][0]);
    expect(text()).toContain("Couldn't change Keep private. Try again.");
    expect(text()).toContain("words 1");
  });
});
