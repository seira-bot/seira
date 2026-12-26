import { EventEmitter, once } from "node:events";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({ app: { name: "Seira" }, Menu: { buildFromTemplate: (template) => template } }));

import { createSiteCopyTransfers } from "../server/browser/site-copy-transfer.ts";
import { json, readBody } from "../server/harness/http.ts";
import environments from "./environments.cjs";
import { buildApplicationMenu } from "./menu.mjs";
import nativeText from "./native-text.cjs";
import { computer, fetchWith, remoteServer, SECRETS, serverFacts, VALUE, WORKER, writeProfile } from "./site-copy.test.fixture.mjs";
import { installSiteCopy } from "./site-copy-main.mjs";
import { SITE_COPY_CSP, SITE_COPY_SCRIPT } from "./site-copy-page.mjs";

const PRELOAD = readFileSync(new URL("./site-copy-preload.cjs", import.meta.url), "utf8");
const TICKET = "/api/browser-sites/copy/ticket", COPY = "/api/browser-sites/copy";

const cleanup = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const undo of cleanup.splice(0).reverse()) await undo();
});

/** Electron's part of the window: the real preload and page script in a DOM, and the real handler in main behind them. */
function electron() {
  const handlers = new Map(), windows = [];
  class BrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      Object.assign(this, { options, visible: false, gone: false, page: new Window() });
      const contents = this.webContents = Object.assign(new EventEmitter(), {
        mainFrame: { url: "data:text/html" }, sent: [], heard: {}, setWindowOpenHandler: (run) => { this.opens = run; },
        send(channel, value) { contents.sent.push([channel, value]); contents.heard[channel]?.({}, structuredClone(value)); },
      });
      windows.push(this);
    }
    async loadURL(url) {
      const { page, webContents: contents } = this;
      this.html = decodeURIComponent(url.slice(url.indexOf(",") + 1));
      page.document.write(this.html.replace(/<script>[\s\S]*<\/script>/, ""));
      vm.runInNewContext(PRELOAD, { require: () => ({
        contextBridge: { exposeInMainWorld: (name, api) => { page[name] = api; } },
        ipcRenderer: { on: (channel, run) => { contents.heard[channel] = run; }, invoke: async (channel, value) => handlers.get(channel)({ sender: contents, senderFrame: contents.mainFrame }, structuredClone(value)) },
      }) });
      new Function("window", "document", SITE_COPY_SCRIPT)(page, page.document);
      await Promise.resolve();
      contents.emit("did-finish-load");
      this.emit("ready-to-show");
    }
    show() { this.visible = true; }
    focus() {}
    hide() { this.visible = false; }
    isDestroyed() { return this.gone; }
    destroy() { if (this.gone) return; this.gone = true; this.visible = false; this.emit("closed"); }
    close() { let stays = false; this.emit("close", { preventDefault: () => { stays = true; } }); if (!stays) this.destroy(); }
  }
  return { app: Object.assign(new EventEmitter(), { commandLine: { hasSwitch: () => false } }), ipcMain: { handle: (channel, run) => handlers.set(channel, run) }, BrowserWindow, handlers, windows };
}

function desktop(remote, more = {}) {
  const shell = electron(), pc = computer(cleanup), asks = [], dialog = { showMessageBox: vi.fn(async () => ({ response: 0 })) };
  const servers = [{ id: "local", kind: "local", name: "Lab" }, { id: "vps", kind: "remote", name: "Office", origin: remote.origin }, { id: "cloud", kind: "remote", name: "My Cloud", origin: "https://cloud.example.com", home: true }];
  let clock = 0;
  const siteCopy = installSiteCopy({
    ...shell, dialog, servers: () => servers, own: (server) => server.kind === "remote" && !server.home, fetch: fetchWith(remote.ca), entry: WORKER, platform: "linux", store: false,
    fork: (...args) => { const child = pc.fork(...args), post = child.postMessage; child.postMessage = (message) => { asks.push(message.ask); post(message); }; return child; },
    parent: () => null, dark: () => true, text: nativeText.englishText, now: () => clock, ...more,
  });
  const win = () => shell.windows.at(-1), $ = (selector) => [...win().page.document.querySelectorAll(selector)];
  const see = {
    title: () => $("h1")[0]?.textContent, text: () => $("main")[0].textContent,
    rows: () => $(".row").map((row) => [row.querySelector(".name").textContent, row.querySelector(".note, .aside")?.textContent ?? ""]),
    button: (label) => $("#foot button").find((node) => node.textContent === label),
    at: (title) => vi.waitFor(() => expect(see.title()).toBe(title), { timeout: 15_000, interval: 10 }),
    pick: (value) => $(`input[value="${value}"]`)[0].click(),
    press: (label) => { expect(see.button(label), `${label} on "${see.title()}"`).toBeDefined(); see.button(label).click(); },
  };
  return {
    ...shell, ...pc, ...see, siteCopy, servers, asks, win, dialog,
    /** Past the moment in which a second click counts for nothing. */
    read: () => { clock += 1_000; },
    async consent(sites = ["shop.example.com"], title = "Copy 1 site to Office?") {
      siteCopy.open("vps");
      await see.at("Copy signed-in sites to Office");
      see.pick("pepper");
      see.press("Continue");
      await see.at("Choose the sites to copy");
      for (const site of sites) see.pick(site);
      see.press("Continue");
      await see.at(title);
      clock += 1_000;
    },
  };
}

/** Requests to the ticket route after the consent screen: the second look at the server first, then the real one. */
const onRealTicket = (then) => {
  const step = { armed: false, seen: 0 };
  return { step, answer: (at, req, res) => at === TICKET && step.armed && (step.seen += 1) > 1 && (then(req, res), true) };
};
const gone = async (child) => { if (child.exitCode === null && child.signalCode === null) await once(child, "exit"); };

describe.runIf(process.platform === "linux")("copying signed-in sites in the app's own window", () => {
  it("goes from the choice to the result, and tells the server nothing about this computer before the person agrees", async () => {
    const said = [];
    for (const method of ["log", "info", "warn", "error", "debug"]) vi.spyOn(console, method).mockImplementation((...parts) => { said.push(parts.map(String).join(" ")); });
    const remote = await remoteServer(cleanup), pc = desktop(remote);
    expect(pc.siteCopy.open("vps")).toBe(true);
    await pc.at("Copy signed-in sites to Office");
    expect(pc.rows()).toEqual([["Personal", "Chrome · Last used"], ["Pepper", "Same browser as Scout"], ["Scout", "Same browser as Pepper"], ["Iris", ""]]);
    expect(pc.button("Continue").disabled, "no bot is chosen for the person").toBe(true);
    pc.pick("pepper");
    pc.press("Continue");

    await pc.at("Choose the sites to copy");
    expect(pc.rows().at(-1)).toEqual(["google.com", "Email"]);
    expect(pc.win().page.document.querySelector('input[value="google.com"]').disabled).toBe(true);
    expect(pc.button("Continue").disabled, "no site is chosen for the person").toBe(true);
    pc.pick("shop.example.com");
    expect(pc.text()).toContain("1 site chosen");
    pc.press("Continue");

    await pc.at("Copy 1 site to Office?");
    for (const words of ["Personal in Chrome, on this computer", `Pepper's browser on Office (${new URL(remote.origin).host})`, "Bots that use this browserPepper and Scout", "Sitesshop.example.com",
      `Anyone who controls ${new URL(remote.origin).host} can use these sign-ins. So can a service that ends TLS in front of it, such as a proxy or a tunnel.`]) expect(pc.text()).toContain(words);
    expect(pc.text()).not.toMatch(/news-site|google|outside a box/);
    expect(pc.win().page.document.activeElement.textContent).toBe("Cancel");
    pc.press("Copy 1 site");
    expect(pc.title(), "the second click of a double click agrees to nothing").toBe("Copy 1 site to Office?");
    expect(remote.asked).toEqual([{ path: TICKET, body: {} }]);

    pc.read();
    pc.press("Copy 1 site");
    await pc.at("Copied 1 site to Office");
    expect(pc.text()).toContain("Copied is not the same as signed in. A site can still ask Pepper to sign in again.");
    expect(pc.text()).toContain("That deletes only the copy: you stay signed in here.");
    expect(remote.written.map(({ value }) => value)).toEqual([VALUE]);
    expect(remote.asked.slice(1).map(({ path, body }) => [path, body.sites ?? null])).toEqual([[TICKET, null], [TICKET, ["shop.example.com"]], [COPY, null]]);
    await gone(pc.children[0]);

    const shown = JSON.stringify(pc.win().webContents.sent);
    for (const secret of SECRETS) expect(shown).not.toContain(secret);
    const logged = [...said, ...pc.printed].join("\n");
    for (const word of [...SECRETS, "shop.example.com", "news-site.org", remote.asked.at(-1).body.ticket]) expect(logged).not.toContain(word);
    pc.press("Close");
    expect(pc.win().gone).toBe(true);
  });

  it("warns when a bot on the server can run outside a box", async () => {
    const facts = serverFacts();
    delete facts.config.botsBoxed;
    const pc = desktop(await remoteServer(cleanup, { facts }));
    await pc.consent();
    expect(pc.text()).toContain("Bots on Office can run outside a box. A command that a bot runs there can then read these sign-ins.");
  });

  it("copies to a server whose bots use the new browser", async () => {
    const facts = serverFacts();
    facts.config.browserEngine.engine = "chrome";
    const remote = await remoteServer(cleanup, { facts }), pc = desktop(remote);
    await pc.consent();
    pc.press("Copy 1 site");
    await pc.at("Copied 1 site to Office");
    expect(remote.written.map(({ value }) => value)).toEqual([VALUE]);
  });

  it.each([["chrome", "agent-browser"], ["agent-browser", "chrome"]])("copies nothing and asks again when the bots move from %s to %s between the ticket and the import", async (before, after) => {
    const facts = serverFacts();
    facts.config.browserEngine.engine = before;
    const remote = await remoteServer(cleanup, { facts, answer: (at) => { if (at === COPY) facts.config.browserEngine.engine = after; return false; } }), pc = desktop(remote);
    await pc.consent();
    pc.press("Copy 1 site");
    await vi.waitFor(() => expect(pc.text()).toContain("Nothing was copied. This changed since you read it: the bot. Check it again."), { timeout: 15_000 });
    expect(remote.asked.filter(({ path }) => path === COPY)).toHaveLength(1);
    expect(remote.written).toEqual([]);

    pc.read();
    pc.press("Copy 1 site");
    await pc.at("Copied 1 site to Office");
    expect(remote.written).toHaveLength(1);
  });

  it("asks for an update before it looks at any browser here when an older server runs the new browser", async () => {
    const facts = serverFacts();
    facts.config.browserEngine.engine = "chrome";
    const remote = await remoteServer(cleanup, { facts, older: true }), pc = desktop(remote);
    pc.siteCopy.open("vps");
    await pc.at("Nothing was copied");
    expect(pc.text()).toContain("Update Seira on Office, then start again.");
    expect(pc.text()).not.toContain("New browser");
    await gone(pc.children[0]);
    expect(pc.asks).toEqual([]);

    facts.config.browserEngine.engine = "agent-browser";
    pc.press("Start again");
    await pc.at("Copy signed-in sites to Office");
  });

  it("carries on after the server's ticket has expired", async () => {
    const real = createSiteCopyTransfers();
    let late = true;
    const transfers = { ...real, take(ticket, session) {
      const clock = late ? vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6 * 60_000) : null;
      try { return real.take(ticket, session); } finally { clock?.mockRestore(); }
    } };
    const remote = await remoteServer(cleanup, { transfers }), pc = desktop(remote);
    await pc.consent();
    pc.press("Copy 1 site");
    await pc.at("Nothing was copied");
    expect(pc.text()).toContain("The copy took more than five minutes, so Office did not take the sign-ins. Start again.");
    expect(remote.written).toEqual([]);

    late = false;
    pc.press("Start again");
    await pc.at("Copy signed-in sites to Office");
    pc.press("Continue");
    await pc.at("Choose the sites to copy");
    pc.press("Continue");
    await pc.at("Copy 1 site to Office?");
    pc.read();
    pc.press("Copy 1 site");
    await pc.at("Copied 1 site to Office");
    expect(remote.written).toHaveLength(1);
  });

  it.each([
    ["the server refuses", (_req, res) => json(res, 403, { error: "words of the server" }), "Only the one owner of a server can copy sign-ins to it."],
    ["the server refuses for a reason of its own", (_req, res) => json(res, 418, { error: "words of the server" }), "Office refused the copy. Start again. If it refuses again, update Seira there. Its answer was code 418."],
    ["the connection stops before the send", (req) => req.socket.destroy(), "Office did not answer, and no sign-in was sent."],
  ])("says that nothing was copied when %s", async (_name, then, words) => {
    const { step, answer } = onRealTicket(then);
    const remote = await remoteServer(cleanup, { answer }), pc = desktop(remote);
    await pc.consent();
    step.armed = true;
    pc.press("Copy 1 site");
    await pc.at("Nothing was copied");
    expect(pc.text()).toContain(words);
    expect(pc.text()).not.toContain("words of the server");
    expect(remote.written).toEqual([]);
  });

  it("says that the sign-ins may be on the server when the connection stops after they were sent", async () => {
    const remote = await remoteServer(cleanup, { answer: (at, req) => at === COPY && (req.socket.destroy(), true) }), pc = desktop(remote);
    await pc.consent();
    pc.press("Copy 1 site");
    await pc.at("The copy may have arrived");
    expect(pc.text()).toContain("They may be on Office. Open Signed-in sites for Pepper there to check. If you don't want them there, choose Sign out.");
    expect(pc.text()).not.toContain("Nothing was copied");
  });

  it("asks again when another bot joins the browser while the person reads", async () => {
    const remote = await remoteServer(cleanup), pc = desktop(remote);
    await pc.consent();
    remote.facts.bots.bots[2].browserProfile = "work";
    pc.press("Copy 1 site");
    await vi.waitFor(() => expect(pc.text()).toContain("Nothing was copied. This changed since you read it: the bots that use its browser. Check it again."));
    expect(pc.text()).toContain("Pepper, Scout and Iris");
    expect(remote.asked.every(({ body }) => body.sites === undefined)).toBe(true);
    expect(remote.written).toEqual([]);

    pc.press("Copy 1 site");
    expect(pc.title(), "the new screen has its own moment").toBe("Copy 1 site to Office?");
    pc.read();
    pc.press("Copy 1 site");
    await pc.at("Copied 1 site to Office");
  });

  it("copies nothing and asks again when another bot joins the browser between the ticket and the import", async () => {
    let joined = false;
    const facts = serverFacts();
    const remote = await remoteServer(cleanup, { facts, answer: (at) => { if (at === COPY && !joined) { joined = true; facts.bots.bots[2].browserProfile = "work"; } return false; } }), pc = desktop(remote);
    await pc.consent();
    pc.press("Copy 1 site");
    await vi.waitFor(() => expect(pc.text()).toContain("Nothing was copied. This changed since you read it: the bots that use its browser. Check it again."), { timeout: 15_000 });
    expect(pc.text()).toContain("Pepper, Scout and Iris");
    expect(remote.asked.filter(({ path }) => path === COPY)).toHaveLength(1);
    expect(remote.written).toEqual([]);

    pc.read();
    pc.press("Copy 1 site");
    await pc.at("Copied 1 site to Office");
    expect(remote.written).toHaveLength(1);
    expect(remote.asked.filter(({ body }) => body.seen).map(({ body }) => body.seen.bots)).toEqual([["pepper", "scout"], ["pepper", "scout", "iris"]]);
  });

  it("asks again without a site that is gone, and never adds one that is new", async () => {
    const remote = await remoteServer(cleanup), pc = desktop(remote);
    await pc.consent(["shop.example.com", "news-site.org"], "Copy 2 sites to Office?");
    writeProfile(pc.home, [".news-site.org", ".new-shop.org"]);
    pc.press("Copy 2 sites");
    await pc.at("Copy 1 site to Office?");
    expect(pc.text()).toContain("This changed since you read it: the sites.");
    expect(pc.text()).toContain("news-site.org");
    expect(pc.text()).not.toMatch(/shop/);
    pc.read();
    pc.press("Copy 1 site");
    await pc.at("Copied 1 site to Office");
    expect(remote.asked.flatMap(({ body }) => body.sites ?? [])).toEqual(["news-site.org"]);
  });

  it("says that it stopped when the reader ends by itself, and starts again with a new one", async () => {
    const pc = desktop(await remoteServer(cleanup));
    await pc.consent();
    pc.children[0].kill("SIGKILL");
    await gone(pc.children[0]);
    pc.press("Copy 1 site");
    await pc.at("Nothing was copied");
    expect(pc.text()).toContain("The copy stopped before any sign-in was sent.");
    pc.press("Start again");
    await pc.at("Copy signed-in sites to Office");
    expect(pc.children).toHaveLength(2);
  });

  it("comes back with the result when the person closed it after the sign-ins went", async () => {
    let finish;
    const remote = await remoteServer(cleanup, { answer: (at, req, res) => at === COPY && (void readBody(req, 4_000_000).then(() => { finish = () => json(res, 200, { imported: { sites: 1, cookies: 1 }, skipped: 0 }); }), true) });
    const pc = desktop(remote);
    await pc.consent();
    pc.press("Copy 1 site");
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"), { timeout: 15_000 });
    pc.win().close();
    expect([pc.win().visible, pc.win().gone]).toEqual([false, false]);
    finish();
    await pc.at("Copied 1 site to Office");
    expect(pc.win().visible).toBe(true);
  });

  it.each([
    ["the server confirms them", (_req, res) => json(res, 200, { imported: { sites: 1, cookies: 1 }, skipped: 0 }), "Copied 1 site to Office", "Copied is not the same as signed in."],
    ["the connection stops", (req) => req.socket.destroy(), "The copy may have arrived", "Open Signed-in sites for Pepper there to check."],
  ])("says how it ended when its page crashed after the sign-ins went and %s", async (_name, end, message, detail) => {
    let finish;
    const remote = await remoteServer(cleanup, { answer: (at, req, res) => {
      if (at !== COPY) return false;
      // The app asks once more when the first answer got lost.
      if (finish) end(req, res); else void readBody(req, 4_000_000).then(() => { finish = () => end(req, res); });
      return true;
    } }), pc = desktop(remote);
    await pc.consent();
    pc.press("Copy 1 site");
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"), { timeout: 15_000 });
    pc.win().webContents.emit("render-process-gone");
    expect(pc.win().gone).toBe(true);
    expect(pc.dialog.showMessageBox, "not before it is known").not.toHaveBeenCalled();
    finish();
    await vi.waitFor(() => expect(pc.dialog.showMessageBox).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message, detail: expect.stringContaining(detail), buttons: ["Close"] })));
  });

  it("sends nothing when its page crashed before the sign-ins went, and says so", async () => {
    let hold = false, go;
    const remote = await remoteServer(cleanup, { answer: (at, _req, res) => at === "/api/config" && hold && (go = () => json(res, 200, serverFacts().config), true) }), pc = desktop(remote);
    await pc.consent();
    hold = true;
    pc.press("Copy 1 site");
    await vi.waitFor(() => expect(go).toBeTypeOf("function"));
    pc.win().webContents.emit("render-process-gone");
    expect(pc.dialog.showMessageBox).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: "Nothing was copied", detail: "The copy stopped before any sign-in was sent." }));
    go();
    await gone(pc.children[0]);
    expect(remote.asked.every(({ body }) => body.sites === undefined)).toBe(true);
    expect(pc.dialog.showMessageBox).toHaveBeenCalledTimes(1);
  });

  it("says nothing when its page crashed before the person agreed", async () => {
    const pc = desktop(await remoteServer(cleanup));
    await pc.consent();
    pc.win().webContents.emit("render-process-gone");
    await gone(pc.children[0]);
    expect(pc.win().gone).toBe(true);
    expect(pc.dialog.showMessageBox).not.toHaveBeenCalled();
  });

  it("sends nothing when the person closed it before the sign-ins went", async () => {
    let hold = false, go;
    const remote = await remoteServer(cleanup, { answer: (at, _req, res) => at === "/api/config" && hold && (go = () => json(res, 200, serverFacts().config), true) }), pc = desktop(remote);
    await pc.consent();
    hold = true;
    pc.press("Copy 1 site");
    await vi.waitFor(() => expect(go).toBeTypeOf("function"));
    pc.press("Cancel");
    expect(pc.win().gone).toBe(true);
    go();
    await gone(pc.children[0]);
    expect(remote.asked.every(({ body }) => body.sites === undefined)).toBe(true);
  });
});

describe("who can use the window that copies signed-in sites", () => {
  const nowhere = { origin: "http://office.example.com", ca: undefined };

  it("takes a step only from its own main frame: a server's page can't press, choose or read", async () => {
    const pc = desktop(nowhere), act = pc.handlers.get("site-copy:act");
    const page = { mainFrame: { url: "https://office.example.com/" } };
    const remote = { sender: page, senderFrame: page.mainFrame };
    for (const action of [{ do: "copy" }, { do: "again" }, { do: "close" }, { do: "choose", profile: "chrome:Default", bot: "pepper" }]) expect(() => act(remote, action)).toThrow(/only available/);

    pc.siteCopy.open("vps");
    await pc.at("Nothing was copied");
    const { webContents } = pc.win(), drawn = webContents.sent.length;
    for (const event of [remote, { sender: webContents, senderFrame: page.mainFrame }, { sender: webContents, senderFrame: null }, { sender: page, senderFrame: webContents.mainFrame }]) {
      expect(() => act(event, { do: "again" })).toThrow(/only available/);
      expect(() => act(event, { do: "close" })).toThrow(/only available/);
    }
    expect(webContents.sent).toHaveLength(drawn);
    expect(pc.win().gone).toBe(false);
    expect([...pc.handlers.keys()], "one channel, and it opens nothing").toEqual(["site-copy:act"]);
  });

  it("runs sandboxed in a session of its own, loads nothing and goes nowhere", async () => {
    const pc = desktop(nowhere);
    pc.siteCopy.open("vps");
    await pc.at("Nothing was copied");
    const win = pc.win(), { preload, ...preferences } = win.options.webPreferences;
    expect(preload).toMatch(/site-copy-preload\.cjs$/);
    expect(preferences).toEqual({ sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false, partition: "seira-site-copy" });
    expect(win.opens()).toEqual({ action: "deny" });
    const leaving = { preventDefault: vi.fn() };
    win.webContents.emit("will-navigate", leaving);
    expect(leaving.preventDefault).toHaveBeenCalled();
    expect(SITE_COPY_CSP).toBe("default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'");
    expect(win.html).toContain(`content="${SITE_COPY_CSP}"`);
    expect(win.html).not.toMatch(/https?:|src=|href=|innerHTML|insertAdjacent/);
  });

  it("shows a hostile name as text", async () => {
    const pc = desktop(nowhere);
    pc.servers[1].name = "\u202e<img src=x onerror=alert(1)>";
    pc.siteCopy.open("vps");
    await pc.at("Nothing was copied");
    expect(pc.text()).toContain("This app reaches <img src=x onerror=alert(1)> at http://office.example.com.");
    expect(pc.text(), "a mark that turns the address after it around").not.toContain("\u202e");
    expect(pc.win().page.document.querySelector("img")).toBeNull();
  });

  it("names the server in plain words in both menus, by its address when its name can't be seen", () => {
    const { siteCopy, servers } = desktop(nowhere), none = () => {};
    const said = (name) => {
      const state = { environments: [{ ...servers[1], name }], activeId: "vps" }, on = { onSwitch: none, onConnect: none, onForget: none, copySites: siteCopy };
      const menu = buildApplicationMenu({ ...state, ...on, onAddFromClipboard: none, onOpenSettings: none, onOrganizationSignIn: none }).find(({ label }) => label === "Server").submenu;
      return [menu.find(({ id }) => id === "copy-signed-in-sites").label, environments.workspaceMenuTemplate(state, on).find(({ id }) => id === "workspace-copy-sites").label];
    };
    expect(said("Off\u202eice\u3164")).toEqual(Array(2).fill("Copy signed-in sites to “Office”…"));
    expect(said("\u3164")).toEqual(Array(2).fill("Copy signed-in sites to “http://office.example.com”…"));
  });

  it("is offered for a server connected by hand only, where this computer's browsers can be read", () => {
    const offered = (more) => { const pc = desktop(nowhere, more); return pc.servers.filter(pc.siteCopy.offers).map(({ id }) => id); };
    expect(offered()).toEqual(["vps"]);
    expect(offered({ platform: "darwin" })).toEqual(["vps"]);
    expect(offered({ platform: "win32" })).toEqual([]);
    expect(offered({ store: true })).toEqual([]);
    const pc = desktop(nowhere);
    for (const id of ["cloud", "local", "https://office.example.com", undefined]) expect(pc.siteCopy.open(id)).toBe(false);
    expect(pc.windows).toEqual([]);
  });

  it("is one window: the same server shows it again, another takes its place, and quitting takes it away", async () => {
    const pc = desktop(nowhere);
    pc.servers.push({ id: "lab", kind: "remote", name: "Lab server", origin: "http://lab.example.com" });
    pc.siteCopy.open("vps");
    pc.siteCopy.open("vps");
    expect(pc.windows).toHaveLength(1);
    pc.siteCopy.open("lab");
    expect(pc.windows.map(({ gone: closed }) => closed)).toEqual([true, false]);
    await pc.at("Nothing was copied");
    expect(pc.text()).toContain("This app reaches Lab server at http://lab.example.com.");
    pc.app.emit("before-quit");
    expect(pc.win().gone).toBe(true);
  });

  it("follows the app's light or dark skin", async () => {
    const pc = desktop(nowhere);
    pc.siteCopy.skin("daylight");
    pc.siteCopy.open("vps");
    await pc.at("Nothing was copied");
    expect(pc.win().options.backgroundColor).toBe("#fcfcfc");
    expect(pc.win().page.document.body.className).toBe("light");
    pc.siteCopy.skin("midnight");
    expect(pc.win().page.document.body.className).toBe("dark");
    pc.siteCopy.skin("no such skin");
    expect(pc.win().page.document.body.className).toBe("dark");
  });
});
