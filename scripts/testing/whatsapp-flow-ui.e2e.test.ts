// A person links a WhatsApp number and works with its chats in the real app: the real server, the real screens in a real
// Chrome, a scripted AI, and a stand-in for the WhatsApp program. The same steps run at desktop size and at 360 px.
// SEIRA_WHATSAPP_SHOTS=DIR keeps a picture of each step there.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";

import { findChrome, launchPipeChrome, type ChromePage, type PipeChrome } from "../../server/testing/chrome-pipe.ts";
import { hostTimeout } from "../../server/testing/host-timeout.ts";
import { launchRestartableServer, type RestartableServer } from "../../server/testing/restartable-server.ts";
import { runControlSeira } from "../control-seira.ts";
import { mountPreview, type MountedPreview } from "./preview-fixture.ts";

const SHOTS = process.env.SEIRA_WHATSAPP_SHOTS;
const PHONE = "15550100505", SELF = `${PHONE}@s.whatsapp.net`, ANN = "15550100601@s.whatsapp.net";
const PAGE = "[data-whatsapp-numbers]", LINK = "[data-whatsapp-link]", QUIET = "[data-whatsapp-quiet]", OLDER = "[data-whatsapp-older]";
const WAIT = hostTimeout(20_000);
const chrome = findChrome();
// The stand-in is a shell script.
const windows = process.platform === "win32";

it.skipIf(!process.env.CI || windows)("finds Chrome on this CI runner", () => {
  expect(chrome, "Google Chrome is preinstalled on GitHub's runners").toBeTruthy();
});

let folder = "";
let server: RestartableServer;
let preview: MountedPreview;
let browser: PipeChrome;
let desk = "", night = "";
const file = (name: string) => join(folder, name);

const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(server.url + path, { method, headers: { "content-type": "application/json", origin: server.url }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
  return await response.json() as any;
};
const numbers = async () => (await api("GET", "/api/whatsapp/numbers")).numbers as { id: string; name: string; phone: string; holders: unknown[] }[];
/** The commands that the WhatsApp program got, without the answers to its events. */
const commands = () => (existsSync(file("received.jsonl")) ? readFileSync(file("received.jsonl"), "utf8").trim() : "").split("\n").filter(Boolean).map((row) => JSON.parse(row) as { type: string; before?: string }).filter(({ type }) => type !== "stored" && type !== "numbers");

beforeAll(async () => {
  if (!chrome || windows) return;
  folder = mkdtempSync(join(tmpdir(), "seira-wa-flow-"));
  const older = [{ chat: ANN, id: "OLD1", sender: ANN, from_me: false, at: Date.now() - 86_400_000, kind: "text", text: "Is the blue lamp in stock?" }];
  const args = [fileURLToPath(new URL("../../server/testing/fake-seira-wa.mjs", import.meta.url)), `--account=${SELF}`, `--link-codes=${JSON.stringify([["K7QD-2PXM", 120]])}`, `--link-when=${file("phone")}`,
    `--session=${file("session.json")}`, `--push=${file("push.json")}`, `--history=${JSON.stringify([older, older])}`, `--log=${file("received.jsonl")}`];
  // A script, because the server starts the program with no arguments.
  writeFileSync(file("seira-wa"), `#!/bin/sh\nexec ${[process.execPath, ...args].map((arg) => `'${arg}'`).join(" ")}\n`);
  for (const [name, value] of Object.entries({ FAKE_CLAUDE_VERSION: "2.1.284", SEIRA_TEST_WHATSAPP_PROGRAM: file("seira-wa") })) vi.stubEnv(name, value);
  server = await launchRestartableServer({ scripted: true });
  const newBot = async (name: string) => ((await runControlSeira(["new-bot", "--name", name, "--url", server.url])) as { bot: { id: string } }).bot.id;
  desk = await newBot("Desk");
  night = await newBot("Night");
  // The card that introduces Seira opens over the app, once some bot has answered.
  const { bots } = await api("GET", "/api/bots") as { bots: { id: string; defaultBot?: boolean }[] };
  for (const { id } of bots.filter(({ defaultBot }) => defaultBot)) await api("PATCH", `/api/bots/${id}`, { welcomed: true });
  const answer = (key: string, match: string, text: string) => ({ key, match: [match], repeat: true, steps: [{ tool: "whatsapp_reply", arguments: { text } }], reply: "Done." });
  writeFileSync(server.planPath, JSON.stringify({
    // The first match counts, and a turn also names the earlier messages of the chat.
    [desk]: { script: [answer("park", "park nearby", "Yes, behind the shop."), answer("open", "open on Sunday", "Yes, from 9 to 12.")] },
    [night]: { script: [answer("late", "still there", "Night here. How can I help?")] },
  }));
  const installed = await fetch(`${server.url}/api/whatsapp/install/file`, { method: "POST", headers: { "content-type": "application/octet-stream", origin: server.url }, body: new Uint8Array(readFileSync(file("seira-wa"))) });
  expect(installed.status, await installed.text()).toBeLessThan(300);
  preview = await mountPreview({ info: { url: server.url } }, { entry: "/scripts/testing/threads-preview.tsx", route: "/__whatsapp.html", title: "WhatsApp", logLevel: "error",
    extraRoutes: [{ path: "/__empty", handler: (_req, res) => void res.setHeader("content-type", "text/html").end("<!doctype html>") }] });
  browser = await launchPipeChrome(chrome, []);
}, hostTimeout(90_000));

afterAll(async () => {
  await browser?.close();
  await preview?.close();
  await server?.close();
  vi.unstubAllEnvs();
  if (folder) rmSync(folder, { recursive: true, force: true });
}, hostTimeout(60_000));

/** A test that failed in the middle leaves no number for the next one. */
afterEach(async () => {
  if (server) for (const { id } of await numbers()) await api("DELETE", `/api/whatsapp/numbers/${id}`, {});
});

/** What the page answers. The questions send their words as data, apart from this code. */
const SCREEN = `window.flow = {
  one: (scope) => document.querySelector(scope),
  text: (scope) => flow.one(scope)?.innerText ?? "",
  // The words of the dialog on top, or of the page.
  top: () => [...document.querySelectorAll("[role=dialog]")].at(-1)?.innerText || document.body.innerText,
  shows: (scope, words) => flow.text(scope).includes(words),
  there: (scope) => !!flow.one(scope),
  gone: (scope) => !flow.one(scope),
  bubble: (words) => [...document.querySelectorAll("[data-whatsapp-chat-view] li")].find((one) => one.innerText.includes(words)),
  noBubble: (words) => !flow.bubble(words),
  named: (scope, name) => [...(flow.one(scope)?.querySelectorAll("button, label") ?? [])].findLast((one) => (one.getAttribute("aria-label") ?? one.innerText).trim().split("\\n")[0] === name),
  drawn: (selector) => [...document.querySelectorAll(selector)].find((one) => one.getClientRects().length > 0),
  inBubble: (words, name) => [...(flow.bubble(words)?.querySelectorAll("button") ?? [])].find((one) => one.innerText === name),
  // Where to click a control that is in view and at rest, with nothing on top, or null.
  at: async (find, ...args) => {
    const target = flow[find](...args);
    if (!target || target.disabled || target.getAttribute("aria-disabled") === "true") return null;
    target.scrollIntoView({ block: "nearest", inline: "nearest" });
    const before = target.getBoundingClientRect();
    // A list learns in the next frame that it moved. Before that it can jump back to its end.
    for (let frame = 0; frame < 2; frame++) await new Promise((next) => requestAnimationFrame(next));
    const box = target.getBoundingClientRect(), x = box.x + box.width / 2, y = box.y + box.height / 2;
    // A control in a drawer that still slides in is elsewhere when the click arrives.
    if (box.x !== before.x || box.y !== before.y) return null;
    return target.contains(document.elementFromPoint(x, y)) ? [x, y] : null;
  },
  choose: (selector, label) => {
    const list = flow.one(selector), option = [...(list?.options ?? [])].find((one) => one.text === label);
    if (!option) return false;
    if (list.value === option.value) return true;
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(list, option.value);
    list.dispatchEvent(new Event("change", { bubbles: true }));
    return false;
  },
  tooWide: (scope) => {
    const dialog = flow.one(scope), box = dialog.getBoundingClientRect();
    const wide = box.left < 0 || box.right > innerWidth || document.documentElement.scrollWidth > innerWidth ? ["the dialog"] : [];
    for (const one of dialog.querySelectorAll("*")) {
      const { overflowX } = getComputedStyle(one), part = one.getBoundingClientRect();
      if (["auto", "scroll"].includes(overflowX) && one.scrollWidth > one.clientWidth + 1) wide.push("scrolls: " + one.outerHTML.slice(0, 120));
      if (part.width > 1 && !one.closest(".sr-only") && (part.right > box.right + 1 || part.left < box.left - 1)) wide.push("sticks out: " + one.outerHTML.slice(0, 120));
    }
    return wide;
  },
}; true`;

/** What a person does in the window. Each click goes to a place on the screen, so it needs a control that is in view with nothing on top. */
function person(page: ChromePage, size: string) {
  let shots = 0;
  const shot = async (name: string) => {
    if (!SHOTS) return;
    mkdirSync(SHOTS, { recursive: true });
    writeFileSync(join(SHOTS, `${size}-${String(++shots).padStart(2, "0")}-${name}.png`), await page.screenshot());
  };
  const ask = async <T>(question: string, ...args: string[]) => {
    await page.evaluate(SCREEN);
    return await page.evaluate<T>(`flow.${question}(...${JSON.stringify(args)})`);
  };
  /** Asks until the answer is something, and gives it. */
  const until = async <T = true>(what: string, [question, ...args]: [string, ...string[]], timeout = WAIT) => {
    let answer: T | null | false = false;
    try {
      await expect.poll(async () => !!(answer = await ask<T | null | false>(question, ...args)), { timeout, interval: 50 }).toBe(true);
    } catch (error) {
      await shot("failure");
      throw new Error(`${what}\nOn the screen:\n${(await ask<string>("top")).slice(0, 2_000)}`, { cause: error });
    }
    return answer as unknown as T;
  };
  const shows = (scope: string, words: string, timeout = WAIT) => until(`${scope} never showed "${words}"`, ["shows", scope, words], timeout);
  const absent = async (scope: string, words: string) => expect(await ask<string>("text", scope)).not.toContain(words);
  const gone = (scope: string) => until(`${scope} stayed`, ["gone", scope]);
  const click = async (what: string, ...find: string[]) => page.click(...await until<[number, number]>(`${what} can't be clicked`, ["at", ...find]));
  /** Clicks the control in `scope` with this name. */
  const press = (scope: string, name: string) => click(`"${name}" in ${scope}`, "named", scope, name);
  const open = (selector: string) => click(selector, "drawn", selector);
  const fill = async (selector: string, value: string) => {
    await open(selector);
    await page.type(value);
  };
  /** Chooses in a native list, which Chrome draws outside the page. */
  const choose = (selector: string, label: string) => until(`${label} can't be chosen in ${selector}`, ["choose", selector, label]);
  /** Nothing is cut off at the side: the dialog is in the window, and no part of it scrolls sideways. */
  const fits = async (scope: string) => expect(await ask<string[]>("tooWide", scope), `${size}: ${scope} fits`).toEqual([]);
  return { shot, until, shows, absent, gone, click, press, open, fill, choose, fits };
}

it.skipIf(!chrome || windows).each([["desktop", 1280, 800], ["360px", 360, 740]] as const)("a person links a number, works with a chat and removes the number: %s", async (size, width, height) => {
  expect(await numbers()).toEqual([]);
  rmSync(file("phone"), { force: true });
  const revoked = () => commands().filter(({ type }) => type === "revoke").length, before = revoked();
  const page = await browser.page();
  await page.size(width, height);
  // Older messages are asked for in Advanced only, and the app reads the mode when it starts.
  const empty = new URL("/__empty", preview.previewUrl).href;
  await page.navigate(empty);
  await page.loaded(empty);
  await page.evaluate(`localStorage.setItem("seira-advanced-mode", "true")`);
  await page.navigate(preview.previewUrl);
  const { shot, until, shows, absent, gone, click, press, open, fill, choose, fits } = person(page, size);
  await shows("main", "What would you like me to do?", hostTimeout(60_000));

  // Apps, and the card of the installed program.
  if (size === "360px") {
    await open('[aria-label="Open bot list"]');
    await press("[data-sidebar-phone-bar]", "Tools");
    await press('[role="menu"]', "Apps");
  } else await open('[data-tour="nav-apps"]');
  await until("the card never said that WhatsApp is installed", ["there", '[data-app-tile="whatsapp"][data-whatsapp-state="installed"]']);
  await press('[data-app-tile="whatsapp"]', "Link a number");

  // The number is linked with a code, and Desk answers its chats.
  await press(LINK, "Use a code");
  await fill("#whatsapp-link-phone", `+${PHONE}`);
  await press(LINK, "Get code");
  await shows(LINK, "K7QD-2PXM");
  await fits(LINK);
  await shot("link-code");
  writeFileSync(file("phone"), "");
  await shows(LINK, "Step 2 of 2");
  await fill("#whatsapp-link-name", "Corner shop");
  await press(LINK, "One bot");
  await choose(`${LINK} select[aria-label="Bot"]`, "Desk");
  await choose("#whatsapp-link-scope", "All chats");
  await fits(LINK);
  await shot("link-who");
  await press(LINK, "Done");
  await gone(LINK);
  await shows(PAGE, "Corner shop");
  await shows(PAGE, "Connected");
  const [number] = await numbers();
  expect(number).toMatchObject({ name: "Corner shop", phone: `+${PHONE}`, holders: [{ id: desk, kind: "bot", role: "answers", scope: "all" }] });
  await fits(PAGE);
  await shot("numbers");
  await open(`[data-whatsapp-row="${number!.id}"]`);

  // Night handles the number too, so a chat can go to it.
  await press(PAGE, "Who handles it");
  await press(PAGE, "Add a bot or department");
  await choose("#whatsapp-holder-who", "Night");
  await press(PAGE, "Answers chats");
  await fits(PAGE);
  await press(PAGE, "Save");
  await shows(`[data-whatsapp-holder-row="bot:${night}"]`, "Night");
  await fits(PAGE);
  await shot("holders");
  await press(PAGE, "Chats");
  await shows(PAGE, "No chats yet");

  const letter = size === "360px" ? "B" : "A";
  let sent = 0;
  /** A message in the chat with Ann, by her or from the phone of the number. */
  const write = (words: string, own = false) => {
    const id = `${letter}${++sent}`;
    const message = { chat: ANN, id, sender: own ? SELF : ANN, from_me: own, at: Date.now(), kind: "text", text: words };
    writeFileSync(file("push.tmp"), JSON.stringify([{ type: "msg", number: number!.id, eid: `e-${id}`, source: "live", message }]));
    renameSync(file("push.tmp"), file("push.json"));
  };

  // A customer writes, and Desk answers.
  const asked = Date.now();
  write("Are you open on Sunday?");
  await open("[data-whatsapp-chat]");
  await shows(PAGE, "Are you open on Sunday?");
  await shows(PAGE, "Yes, from 9 to 12.");
  const answered = Date.now() - asked;
  await shows(PAGE, "Handled by Desk");
  await fits(PAGE);
  await shot("chat");

  // The person answers from the phone: bots are quiet, until the person lets them answer.
  write("I have this one.", true);
  await until("the chat never said that bots are quiet", ["there", QUIET]);
  write("Can I park nearby?");
  await shows(PAGE, "Can I park nearby?");
  await fits(PAGE);
  await shot("quiet");
  // Twice the time that an answer took.
  await new Promise((resolve) => setTimeout(resolve, 2 * answered));
  await absent(PAGE, "Yes, behind the shop.");
  await press(QUIET, "Let bots answer now");
  await gone(QUIET);
  await shows(PAGE, "Yes, behind the shop.");

  // The chat goes to Night, which answers the next message.
  write("One moment please.", true);
  await until("the chat never said again that bots are quiet", ["there", QUIET]);
  await press(QUIET, "Hand to…");
  await press(QUIET, "Night");
  await shows(PAGE, "Handled by Night");
  await shot("handed");
  await press(QUIET, "Let bots answer now");
  await gone(QUIET);
  write("Are you still there?");
  await shows(PAGE, "Night here. How can I help?");

  // Unsend asks first, and takes the message back for everyone.
  await click("Unsend of the message of Night", "inBubble", "Night here.", "Unsend");
  await shows(PAGE, "Unsend this message for everyone?");
  await shot("unsend");
  await press('[aria-label="Unsend this message for everyone?"]', "Unsend");
  await until("the message stayed", ["noBubble", "Night here."]);
  await shows(PAGE, "This message was deleted");
  expect(revoked()).toBe(before + 1);

  // The phone sends the messages from before the number was linked.
  await press(OLDER, "Load older messages");
  await shows(PAGE, "Is the blue lamp in stock?");
  expect(commands().filter(({ type }) => type === "history_request").at(-1)).toMatchObject({ before: `${letter}1` });
  await fits(PAGE);
  await shot("older");

  // The number is removed when the time for Undo is over.
  await press(PAGE, "Back to chats");
  await fits(PAGE);
  await shot("inbox");
  await press(PAGE, "Back to numbers");
  await open(`[data-whatsapp-row="${number!.id}"]`);
  await press(PAGE, "Number options");
  await press('[role="menu"]', "Remove number");
  await shows(PAGE, "Corner shop removed");
  await shows(PAGE, "No numbers linked yet.");
  await fits(PAGE);
  await shot("removed");
  expect(await numbers()).toHaveLength(1);
  await expect.poll(numbers, { timeout: WAIT }).toEqual([]);
  await expect.poll(() => commands().at(-1)?.type, { timeout: WAIT }).toBe("logout");
  await page.navigate("about:blank");
}, hostTimeout(180_000));
