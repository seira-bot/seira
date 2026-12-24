// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { WHATSAPP_REMOVE_UNDO_S, type WhatsAppNumberRecord } from "../../shared/whatsapp-numbers";
import { setLocale } from "./i18n";
import { useWhatsAppNumbers, WHATSAPP_NUMBERS_POLL_MS, type WhatsAppNumbersControls } from "./whatsapp-numbers";

const NUMBERS = "/api/whatsapp/numbers";
const BOTS = [{ id: "b1", name: "Kiri" }];
type Answer = { status: number; body: unknown };
const ok = (body: unknown = { ok: true }): Answer => ({ status: 200, body });

let host: HTMLDivElement;
let root: Root;
let controls: WhatsAppNumbersControls;
let requests: { method: string; path: string; body: any }[];
let records: WhatsAppNumberRecord[];
/** What the server says next to each kind of request. Without one, it does what was asked. */
let answers: Partial<Record<"GET" | "POST" | "PATCH" | "DELETE", () => Promise<Answer>>>;
/** Removals of one window stay until it closes, so each test has its own ids. */
let round = 0;
let a = "", b = "", c = "";

function Probe({ open, glance }: { open: boolean; glance?: boolean }) {
  controls = useWhatsAppNumbers(open, BOTS, glance);
  return null;
}
const render = (open: boolean, glance = false) => act(async () => { root.render(createElement(Probe, { open, glance })); });
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const sent = (method: string) => requests.filter((request) => request.method === method);
const ids = () => controls.numbers?.map(({ id }) => id);
const names = () => controls.numbers?.map(({ name }) => name);
const UNDO_MS = WHATSAPP_REMOVE_UNDO_S * 1_000;

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  vi.useFakeTimers();
  round += 1;
  [a, b, c] = [`a${round}`, `b${round}`, `c${round}`] as [string, string, string];
  requests = [];
  answers = {};
  records = [
    { id: a, name: "Shop", phone: "+15550100101", status: { state: "connected" }, holders: [{ id: "b1", kind: "bot", role: "answers", scope: "all" }], rules: [], groups: "mentioned", privateCount: 0, dailyLimit: 30 },
    { id: b, phone: "+15550100102", status: { state: "reconnecting" }, holders: [], rules: [], groups: "mentioned", privateCount: 0, dailyLimit: 30 },
    { id: c, status: { state: "signed_out" }, holders: [{ id: "gone", kind: "bot", role: "read", scope: "all" }], rules: [], groups: "mentioned", privateCount: 0, dailyLimit: 30 },
  ];
  vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
    const method = (init.method ?? "GET") as "GET" | "POST" | "PATCH" | "DELETE";
    const body = typeof init.body === "string" ? JSON.parse(init.body) as { name: string } : undefined;
    requests.push({ method, path, body });
    const id = path.split("/").at(-1);
    let answer = await answers[method]?.();
    if (!answer) {
      if (method === "DELETE") records = records.filter((record) => record.id !== id);
      if (method === "PATCH") records = records.map((record) => (record.id === id ? { ...record, ...body } : record));
      answer = ok(method === "GET" ? { numbers: records } : undefined);
    }
    return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { "content-type": "application/json" } });
  });
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(async () => {
  // Ends an Undo time that a test left open.
  await pass(UNDO_MS);
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("the list", () => {
  it("knows the name of each bot, also of one that is gone", async () => {
    await render(true);
    expect(controls.botName("b1")).toBe("Kiri");
    expect(controls.botName("gone")).toBe("Removed bot");
  });

  it("asks for nothing while the page is closed, and stops reading when it closes", async () => {
    await render(false);
    await pass(10_000);
    expect(requests).toEqual([]);
    expect(controls.numbers).toBeNull();
    await render(true);
    expect(requests.map(({ method, path }) => [method, path])).toEqual([["GET", NUMBERS]]);
    await render(false);
    await pass(10_000);
    expect(requests).toHaveLength(1);
  });

  it("reads once at a glance, and again when the window gets the focus", async () => {
    await render(false, true);
    await pass(10_000);
    expect(requests).toHaveLength(1);
    expect(ids()).toEqual([a, b, c]);
    records = records.slice(1);
    await act(async () => void window.dispatchEvent(new Event("focus")));
    expect(requests).toHaveLength(2);
    expect(ids()).toEqual([b, c]);
  });

  it("does not read at a glance while the page is open or after it is gone", async () => {
    await render(true, true);
    expect(sent("GET")).toHaveLength(1);
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(sent("GET")).toHaveLength(1);
    await render(false, true);
    const before = sent("GET").length;
    await render(false, false);
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(sent("GET")).toHaveLength(before);
  });

  it("shows no problem at a glance: a failed read keeps the list, and a refused one leaves none", async () => {
    await render(false, true);
    answers.GET = async () => ({ status: 500, body: {} });
    await act(async () => void window.dispatchEvent(new Event("focus")));
    expect(ids()).toEqual([a, b, c]);
    answers.GET = async () => ({ status: 404, body: { code: "not_available" } });
    await act(async () => void window.dispatchEvent(new Event("focus")));
    expect(controls).toMatchObject({ numbers: null, problem: null });
  });

  it("names each number and each holder", async () => {
    await render(true);
    expect(names()).toEqual(["Shop", "+15550100102", "WhatsApp"]);
    expect(controls.numbers!.map(({ holders }) => holders.map(({ name }) => name))).toEqual([["Kiri"], [], ["Removed bot"]]);
  });

  it("AC-24: shows a new status after one more read", async () => {
    await render(true);
    records = [{ ...records[0]!, status: { state: "signed_out" } }, ...records.slice(1)];
    await pass(WHATSAPP_NUMBERS_POLL_MS);
    expect(controls.numbers![0]!.status).toEqual({ state: "signed_out" });
  });

  it("does not go back to an older answer that comes late", async () => {
    let late = (_answer: Answer) => {};
    answers.GET = () => new Promise((resolve) => { late = resolve; });
    await render(true);
    await render(false);
    delete answers.GET;
    await render(true);
    expect(ids()).toEqual([a, b, c]);
    await act(async () => late(ok({ numbers: [] })));
    expect(ids()).toEqual([a, b, c]);
  });

  it("says that it has no list yet, tries again, and keeps an old list without a warning", async () => {
    answers.GET = async () => { throw new TypeError("offline"); };
    await render(true);
    expect(controls).toMatchObject({ numbers: null, problem: { kind: "list" } });
    delete answers.GET;
    await pass(WHATSAPP_NUMBERS_POLL_MS);
    expect(controls.problem).toBeNull();
    expect(ids()).toEqual([a, b, c]);
    answers.GET = async () => ({ status: 409, body: { error: "WhatsApp is not running.", code: "not_running" } });
    await pass(WHATSAPP_NUMBERS_POLL_MS);
    expect(ids()).toEqual([a, b, c]);
    expect(controls.problem).toBeNull();
  });
});

describe("rename", () => {
  it("shows the new name at once and saves it", async () => {
    await render(true);
    let answer = (_answer: Answer) => {};
    answers.PATCH = () => new Promise((resolve) => { answer = resolve; });
    await act(async () => controls.rename(a, "  Night   desk "));
    expect(names()![0]).toBe("Night desk");
    expect(sent("PATCH")).toEqual([{ method: "PATCH", path: `${NUMBERS}/${a}`, body: { name: "Night desk" } }]);
    // A read that started before the server saved it does not bring the old name back.
    await pass(WHATSAPP_NUMBERS_POLL_MS);
    expect(names()![0]).toBe("Night desk");
    records = [{ ...records[0]!, name: "Night desk" }, ...records.slice(1)];
    await act(async () => answer(ok()));
    expect(names()![0]).toBe("Night desk");
  });

  it("sends nothing for the same name or an empty one", async () => {
    await render(true);
    await act(async () => { controls.rename(a, "Shop"); controls.rename(a, "   "); controls.rename("other", "Shop"); });
    expect(sent("PATCH")).toEqual([]);
  });

  it("shows the old name again and says so when it was not saved", async () => {
    await render(true);
    answers.PATCH = async () => ({ status: 500, body: { error: "no" } });
    await act(async () => controls.rename(a, "Night desk"));
    expect(names()![0]).toBe("Shop");
    expect(controls.problem).toEqual({ kind: "rename", name: "Shop" });
    delete answers.PATCH;
    await act(async () => controls.rename(a, "Night desk"));
    expect(controls.problem).toBeNull();
  });
});

describe("remove (AC-27)", () => {
  it("takes the number off the page at once, and tells the server only after the Undo time of 10 seconds", async () => {
    expect(UNDO_MS).toBe(10_000);
    await render(true);
    await act(async () => controls.remove(a));
    expect(ids()).toEqual([b, c]);
    expect(controls.removed).toEqual({ id: a, name: "Shop" });
    await pass(UNDO_MS - 1);
    expect(sent("DELETE")).toEqual([]);
    expect(ids()).toEqual([b, c]);
    await pass(1);
    expect(sent("DELETE").map(({ path }) => path)).toEqual([`${NUMBERS}/${a}`]);
    expect(controls.removed).toBeNull();
    await act(async () => controls.undoRemove());
    expect(ids()).toEqual([b, c]);
  });

  it("brings it back at its place with Undo, and never removes it on the server", async () => {
    await render(true);
    await act(async () => controls.remove(a));
    await pass(UNDO_MS - 1);
    await act(async () => controls.undoRemove());
    expect(ids()).toEqual([a, b, c]);
    expect(controls.removed).toBeNull();
    await pass(UNDO_MS * 2);
    expect(sent("DELETE")).toEqual([]);
  });

  it("goes on when the page closes, and Undo still works when it opens again", async () => {
    await render(true);
    await act(async () => controls.remove(a));
    await render(false);
    await pass(UNDO_MS / 2);
    await render(true);
    expect(controls.removed?.id).toBe(a);
    expect(ids()).toEqual([b, c]);
    await render(false);
    await pass(UNDO_MS / 2);
    expect(sent("DELETE")).toHaveLength(1);
  });

  it("sends nothing when the window closes in the Undo time, so the number stays", async () => {
    await render(true);
    await act(async () => controls.remove(a));
    window.dispatchEvent(new Event("beforeunload"));
    window.dispatchEvent(new Event("pagehide"));
    document.dispatchEvent(new Event("visibilitychange"));
    await pass(UNDO_MS - 1);
    expect(sent("DELETE")).toEqual([]);
    await act(async () => controls.undoRemove());
  });

  it("ends the Undo time of the first number when a second one is removed", async () => {
    await render(true);
    await act(async () => controls.remove(a));
    await act(async () => controls.remove(b));
    expect(sent("DELETE").map(({ path }) => path)).toEqual([`${NUMBERS}/${a}`]);
    expect(controls.removed).toEqual({ id: b, name: "+15550100102" });
    await act(async () => controls.undoRemove());
    expect(ids()).toEqual([b, c]);
  });

  it("brings the number back and says so when the server could not remove it", async () => {
    await render(true);
    answers.DELETE = async () => ({ status: 500, body: { error: "no", code: "failed" } });
    await act(async () => controls.remove(a));
    await pass(UNDO_MS);
    expect(ids()).toEqual([a, b, c]);
    expect(controls.problem).toEqual({ kind: "remove", name: "Shop" });
    await render(false);
    await render(true);
    expect(controls.problem).toBeNull();
  });

  it("is content when another window removed it first", async () => {
    await render(true);
    answers.DELETE = async () => ({ status: 404, body: { error: "No such number.", code: "no_number" } });
    await act(async () => controls.remove(a));
    await pass(UNDO_MS);
    expect(ids()).toEqual([b, c]);
    expect(controls.problem).toBeNull();
  });
});

describe("who handles a number", () => {
  it("saves a setting and shows what the server has", async () => {
    await render(true);
    let saved: boolean | undefined;
    await act(async () => { saved = await controls.change(a, { groups: "never" }); });
    expect(saved).toBe(true);
    expect(sent("PATCH")).toEqual([{ method: "PATCH", path: `${NUMBERS}/${a}`, body: { groups: "never" } }]);
    expect(controls.numbers![0]!.groups).toBe("never");
    answers.PATCH = async () => ({ status: 500, body: {} });
    await act(async () => { saved = await controls.change(a, { groups: "always" }); });
    expect(saved).toBe(false);
    expect(controls.numbers![0]!.groups).toBe("never");
  });

  it.each([["answers", 200], ["fails", 500]])("ends a change only when the list is from after it, also when a poll took the place of its own read, which %s late", async (_how, status) => {
    await render(true);
    const reads: (() => void)[] = [];
    answers.POST = async () => { records = records.map((record) => ({ ...record, dailyLimit: 5 })); return ok(); };
    answers.GET = () => new Promise((done) => { const now = records; const first = reads.length === 0; reads.push(() => done(first ? { status, body: { numbers: now } } : ok({ numbers: now }))); });
    const done = vi.fn();
    // The read of the change begins, and then the poll.
    await act(async () => { void controls.setRule(b, { action: "move", rule: "r1", before: null }).then(done); });
    await pass(WHATSAPP_NUMBERS_POLL_MS);
    expect(reads).toHaveLength(2);
    await act(async () => reads[0]!());
    expect(done).not.toHaveBeenCalled();
    expect(controls.numbers![0]!.dailyLimit).toBe(30);
    await act(async () => reads[1]!());
    expect(done).toHaveBeenCalledWith(null);
    expect(controls.numbers![0]!.dailyLimit).toBe(5);
    delete answers.GET;
  });

  it("reads again when the list after a change fails, and says so until it has a new one", async () => {
    await render(true);
    const move = () => act(async () => { expect(await controls.setRule(b, { action: "move", rule: "r1", before: null })).toBeNull(); });
    let fails = 1;
    answers.GET = async () => ((fails -= 1) >= 0 ? { status: 500, body: {} } : ok({ numbers: records }));
    records = records.map((record) => ({ ...record, dailyLimit: 5 }));
    await move();
    expect(controls).toMatchObject({ problem: null, numbers: [{ dailyLimit: 5 }, {}, {}] });
    fails = 2;
    await move();
    expect(controls.problem).toMatchObject({ kind: "list" });
    expect(ids()).toEqual([a, b, c]);
    await pass(WHATSAPP_NUMBERS_POLL_MS);
    expect(controls.problem).toBeNull();
    // A change that was not saved has its own words.
    answers.POST = async () => ({ status: 500, body: {} });
    fails = 2;
    await act(async () => { expect(await controls.setRule(b, { action: "remove", rule: "r1" })).toBe("failed"); });
    expect(controls.problem).toBeNull();
  });

  it("sends a holder and says why it was not saved", async () => {
    await render(true);
    const add = { action: "add", kind: "bot", id: "b1", role: "read", scope: "all" } as const, remove = { action: "remove", kind: "bot", id: "b1" } as const;
    const save = async (what: typeof add | typeof remove) => {
      let problem: unknown;
      await act(async () => { problem = await controls.setHolder(b, what); });
      return problem;
    };
    expect(await save(add)).toBeNull();
    expect(sent("POST")).toEqual([{ method: "POST", path: `${NUMBERS}/${b}/holders`, body: add }]);
    for (const code of ["no_holder", "taken", "gone", "no_chat"]) {
      answers.POST = async () => ({ status: 409, body: { error: "No.", code } });
      expect(await save(add)).toBe(code);
    }
    answers.POST = async () => ({ status: 409, body: { error: "No.", code: "not_running" } });
    expect(await save(add)).toBe("failed");
    // Another window removed it first, so what the person wants is so.
    answers.POST = async () => ({ status: 409, body: { error: "No.", code: "gone" } });
    expect(await save(remove)).toBeNull();
  });

  it("sends a rule and says why it was not saved", async () => {
    await render(true);
    const move = { action: "move", rule: "r1", before: null } as const, remove = { action: "remove", rule: "r1" } as const;
    const save = async (what: typeof move | typeof remove) => {
      let problem: unknown;
      await act(async () => { problem = await controls.setRule(b, what); });
      return problem;
    };
    expect(await save(move)).toBeNull();
    expect(sent("POST")).toEqual([{ method: "POST", path: `${NUMBERS}/${b}/rules`, body: move }]);
    for (const [code, problem] of [["no_holder", "no_holder"], ["taken", "taken"], ["gone", "gone"], ["no_chat", "no_chat"], ["full", "full"], ["not_running", "failed"]]) {
      answers.POST = async () => ({ status: 409, body: { error: "No.", code } });
      expect(await save(move)).toBe(problem);
    }
    answers.POST = async () => ({ status: 409, body: { error: "No.", code: "gone" } });
    expect(await save(remove)).toBeNull();
  });
});
