// @vitest-environment happy-dom
import { act, createElement, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useWhatsAppLink, whatsappSetupBots, whatsappSetupDepartments, WHATSAPP_LINK_POLL_MS, type WhatsAppLinkControls } from "./whatsapp-link";

type Answer = { status: number; body: unknown };
const BOTS = [{ id: "b1", name: "Kiri" }, { id: "b2", name: "Milo" }];
const DEPARTMENTS = [{ id: "Care", name: "Care", members: ["Kiri"] }];
const LINKS = "/api/whatsapp/links";
const ok = (body: unknown, status = 200): Answer => ({ status, body });
const qr = (code: string, expiresInMs = 20_000) => ({ phase: "code", method: "qr", code, expiresInMs });

let host: HTMLDivElement;
let root: Root;
let link: WhatsAppLinkControls;
let requests: { method: string; path: string; body: any; init: RequestInit }[];
let starts: number;
let view: unknown;
let start: () => Promise<Answer>;
let save: () => Promise<Answer>;

let again: string | undefined;

function Probe({ open }: { open: boolean }) {
  link = useWhatsAppLink(open, BOTS, DEPARTMENTS, again);
  return null;
}
const render = async (open: boolean, strict = false) => {
  const probe = createElement(Probe, { open });
  await act(async () => { root.render(strict ? createElement(StrictMode, null, probe) : probe); });
};
const pass = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
const poll = () => pass(WHATSAPP_LINK_POLL_MS);
const sent = (method: string) => requests.filter((request) => request.method === method);

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  requests = [];
  starts = 0;
  again = undefined;
  view = { phase: "waiting" };
  start = async () => ok({ id: `L${(starts += 1)}`, phase: "waiting" }, 201);
  save = async () => ok({ ok: true });
  vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    requests.push({ method, path, body: typeof init.body === "string" ? JSON.parse(init.body) : undefined, init });
    const answer = method === "POST" ? await start() : method === "PUT" ? await save() : method === "DELETE" ? ok({ ok: true }) : await (typeof view === "function" ? (view as () => Promise<Answer>)() : ok(view));
    return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { "content-type": "application/json" } });
  });
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("the QR code", () => {
  it("asks for nothing while the dialog is closed, and for one link when it opens", async () => {
    await render(false);
    await pass(10_000);
    expect(requests).toEqual([]);
    await render(true);
    expect(requests.map(({ method, path, body }) => ({ method, path, body }))).toEqual([{ method: "POST", path: LINKS, body: { method: "qr" } }]);
    expect(link).toMatchObject({ qr: null, waiting: true, problem: null });
  });

  it("asks for one link also when React runs its effects twice", async () => {
    await render(true, true);
    await poll();
    expect(sent("POST")).toHaveLength(1);
    expect(sent("DELETE")).toEqual([]);
  });

  it("shows each new code at the next read, counts it down, and shows none after its time", async () => {
    await render(true);
    view = qr("one", 3_000);
    await poll();
    expect(WHATSAPP_LINK_POLL_MS).toBeLessThan(2_000);
    expect(link.qr).toEqual({ value: "one", secondsLeft: 3 });
    view = qr("two", 60_000);
    await poll();
    expect(link.qr).toEqual({ value: "two", secondsLeft: 60 });
    view = async () => { throw new TypeError("offline"); };
    await pass(5_000);
    expect(link.qr).toEqual({ value: "two", secondsLeft: 55 });
    await pass(55_000);
    expect(link).toMatchObject({ qr: null, waiting: true });
    view = qr("three");
    await poll();
    expect(link.qr?.value).toBe("three");
  });

  it.each(["expired", "failed"] as const)("says that the link ended (%s), stops reading, and gets a new code when asked", async (reason) => {
    await render(true);
    view = { phase: "ended", reason };
    await poll();
    expect(link).toMatchObject({ qr: null, waiting: false, problem: reason });
    const reads = sent("GET").length;
    await pass(10_000);
    expect(sent("GET")).toHaveLength(reads);
    view = qr("new");
    await act(async () => link.newQr());
    expect(link).toMatchObject({ waiting: true, problem: null });
    await poll();
    expect(link.qr?.value).toBe("new");
    expect(sent("GET").at(-1)?.path).toBe(`${LINKS}/L2`);
  });

  it("ends when the server does not know the link any more", async () => {
    await render(true);
    view = async () => ok({ error: "This link has ended.", code: "no_link" }, 404);
    await poll();
    expect(link.problem).toBe("failed");
  });

  it.each([["busy", 409, "busy"], ["not_running", 409, "not_running"], ["not_available_here", 403, "not_available_here"], ["failed", 500, "failed"]] as const)("says why a link cannot start: %s", async (code, status, problem) => {
    start = async () => ok({ error: "no", code }, status);
    await render(true);
    expect(link).toMatchObject({ waiting: false, problem });
  });
});

describe("closing", () => {
  it("cancels the link and forgets the code", async () => {
    await render(true);
    view = qr("one");
    await poll();
    await render(false);
    expect(link.qr).toBeNull();
    expect(sent("DELETE").map(({ path, init }) => [path, init.keepalive])).toEqual([[`${LINKS}/L1`, true]]);
    const count = requests.length;
    await pass(10_000);
    expect(requests).toHaveLength(count);
  });

  it("cancels a link whose start is answered after the dialog closed", async () => {
    let answer: (value: Answer) => void = () => {};
    start = () => new Promise((resolve) => { answer = resolve; });
    await render(true);
    await render(false);
    expect(sent("DELETE")).toEqual([]);
    await act(async () => answer(ok({ id: "late", phase: "waiting" }, 201)));
    expect(sent("DELETE").map(({ path }) => path)).toEqual([`${LINKS}/late`]);
    await pass(10_000);
    expect(sent("GET")).toEqual([]);
  });

  it("starts the next link only after the one before it was answered", async () => {
    const answers: ((value: Answer) => void)[] = [];
    start = () => new Promise((resolve) => { answers.push(resolve); });
    await render(true);
    await render(false);
    await render(true);
    expect(answers).toHaveLength(1);
    await act(async () => answers[0]!(ok({ id: "first", phase: "waiting" }, 201)));
    expect(answers).toHaveLength(2);
    await act(async () => answers[1]!(ok({ id: "second", ...qr("two") }, 201)));
    expect(link.qr?.value).toBe("two");
  });

  it("ignores a read that is answered after the dialog closed", async () => {
    await render(true);
    let answer: (value: Answer) => void = () => {};
    view = () => new Promise<Answer>((resolve) => { answer = resolve; });
    await poll();
    await render(false);
    await act(async () => answer(ok({ phase: "linked", number: "n1" })));
    expect(link.stage).toBe("link");
  });

  it("cancels the link when the window goes away, and keeps a number that is linked", async () => {
    await render(true);
    await act(async () => { window.dispatchEvent(new Event("pagehide")); });
    expect(sent("DELETE")).toHaveLength(1);
    expect(link.problem).toBe("failed");
    view = { phase: "linked", number: "n1", phone: "+15550100505" };
    await act(async () => link.newQr());
    await poll();
    await act(async () => { window.dispatchEvent(new Event("pagehide")); });
    expect(link.stage).toBe("who");
    await render(false);
    expect(sent("DELETE")).toHaveLength(1);
  });
});

describe("the pairing code", () => {
  const code = { phase: "code", method: "code", code: "K7QD2PXM", expiresInMs: 160_000 };

  it("needs the country code, and sends the number only when it is asked for", async () => {
    await render(true);
    await act(async () => link.setMethod("code"));
    expect(link).toMatchObject({ code: null, waiting: false, problem: null });
    await act(async () => link.setPhone("555 010 0505"));
    await act(async () => link.getCode());
    expect(link.phoneInvalid).toBe(true);
    expect(sent("POST")).toHaveLength(1);
    await act(async () => link.setPhone("+1 555 010 0505"));
    expect(link.phoneInvalid).toBe(false);
    view = code;
    await act(async () => link.getCode());
    expect(sent("POST").at(-1)?.body).toEqual({ method: "code", phone: "+15550100505" });
    expect(link.waiting).toBe(true);
    await poll();
    expect(link).toMatchObject({ code: "K7QD-2PXM", waiting: false });
  });

  it("cancels the code when the person changes the phone number", async () => {
    await render(true);
    await act(async () => link.setMethod("code"));
    await act(async () => link.setPhone("+1 555 010 0505"));
    view = code;
    await act(async () => link.getCode());
    await poll();
    await act(async () => link.setPhone("+1 555 010 0506"));
    expect(link.code).toBeNull();
    expect(sent("DELETE").at(-1)?.path).toBe(`${LINKS}/L2`);
  });

  it("gets a new QR code when the person goes back to it, but not when the first one still works", async () => {
    await render(true);
    view = qr("one");
    await poll();
    await act(async () => link.setMethod("code"));
    expect(link.qr).toBeNull();
    await act(async () => link.setMethod("qr"));
    expect(link.qr?.value).toBe("one");
    expect(sent("POST")).toHaveLength(1);
    await act(async () => link.setMethod("code"));
    await act(async () => link.setPhone("+1 555 010 0505"));
    await act(async () => link.getCode());
    await act(async () => link.setMethod("qr"));
    expect(sent("POST").map(({ body }) => body.method)).toEqual(["qr", "code", "qr"]);
  });
});

describe("a number that is linked again", () => {
  it("sends its id with each start, and has no second step", async () => {
    again = "n1";
    await render(true);
    await act(async () => link.setMethod("code"));
    await act(async () => link.setPhone("+1 555 010 0505"));
    await act(async () => link.getCode());
    expect(sent("POST").map(({ body }) => body)).toEqual([{ method: "qr", number: "n1" }, { method: "code", phone: "+15550100505", number: "n1" }]);
    expect(link.linkedAgain).toBe(false);
    view = { phase: "linked", number: "n1", phone: "+15550100505" };
    await poll();
    expect(link).toMatchObject({ linkedAgain: true, stage: "link", problem: null });
  });

  it.each([["other_phone", undefined], ["already_linked", "Corner shop"]] as const)("tells why it ended: %s", async (reason, name) => {
    await render(true);
    view = { phase: "ended", reason, ...(name === undefined ? {} : { name }) };
    await poll();
    expect(link).toMatchObject({ problem: reason, problemName: name });
  });
});

describe("the step after linking", () => {
  const linked = async (more: object = { phone: "+15550100505" }) => {
    await render(true);
    view = { phase: "linked", number: "n1", ...more };
    await poll();
  };

  it("opens when the phone linked the number, and stops reading once the phone number is known", async () => {
    await linked({});
    expect(link).toMatchObject({ stage: "who", linkedPhone: "" });
    view = { phase: "linked", number: "n1", phone: "+15550100505" };
    await poll();
    expect(link.linkedPhone).toBe("+15550100505");
    const count = requests.length;
    await pass(10_000);
    expect(requests).toHaveLength(count);
  });

  it("saves what the person picked, and gives the number to the page", async () => {
    await linked();
    await act(async () => link.changeSetup({ name: " Night   desk ", choice: "bot", botId: "b2", scope: "new" }));
    let number: unknown;
    await act(async () => { number = await link.finish(); });
    expect(sent("PUT").map(({ path, body }) => ({ path, body }))).toEqual([{ path: "/api/whatsapp/numbers/n1/setup", body: { name: "Night desk", holder: { kind: "bot", id: "b2", scope: "new" } } }]);
    expect(number).toMatchObject({ id: "n1", name: "Night desk", phone: "+15550100505", holders: [{ name: "Milo", scope: "new" }] });
  });

  it.each([["no_holder", 409, "gone"], ["failed", 500, "failed"]] as const)("keeps the step open when it was not saved (%s)", async (code, status, problem) => {
    await linked();
    save = async () => ok({ error: "no", code }, status);
    let number: unknown;
    await act(async () => { number = await link.finish(); });
    expect(number).toBeNull();
    expect(link).toMatchObject({ stage: "who", saving: false, saveProblem: problem });
    await act(async () => link.changeSetup({ scope: "new" }));
    expect(link.saveProblem).toBeNull();
  });

  it("keeps the number with nobody to handle it when the person leaves, also when the name cannot be saved", async () => {
    await linked();
    let number: unknown;
    await act(async () => { number = await link.finish(true); });
    expect(number).toMatchObject({ id: "n1", name: "+15550100505", holders: [] });
    expect(sent("PUT")).toEqual([]);
    save = async () => { throw new TypeError("offline"); };
    await act(async () => link.changeSetup({ name: "Shop" }));
    await act(async () => { number = await link.finish(true); });
    expect(number).toMatchObject({ name: "Shop", holders: [] });
    expect(sent("PUT").at(-1)?.body).toEqual({ name: "Shop", holder: null });
  });

  it("gives no number before it is linked", async () => {
    await render(true);
    expect(await link.finish()).toBeNull();
  });
});

it("offers the bots and departments of this Seira that can handle a number", () => {
  const bots = [{ id: "b1", name: "Kiri", section: "Care" }, { id: "b2", name: "Gone", section: "Care", movedTo: {} }, { id: "b3", name: "Milo" }];
  expect(whatsappSetupBots(bots)).toEqual([{ id: "b1", name: "Kiri" }, { id: "b3", name: "Milo" }]);
  expect(whatsappSetupDepartments(bots, ["Care", "Empty"])).toEqual([{ id: "Care", name: "Care", members: ["Kiri"] }]);
});
