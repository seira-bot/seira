// Copy signed-in sites in real Electron, on Linux: the app's own window, preload, reader process and requests, against the
// real receiving routes. The browser profile, the servers and the sign-ins are made up, and the password store is out of
// reach. Pictures of each step, dark and light, and receipt.json go to the folder.
//
//   xvfb-run -a -s "-screen 0 1600x1400x24" node scripts/verify-site-copy.mjs [folder]
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const FLAG = "--seira-site-copy-fixture";
const SITES = ["forum.example.org", "shop.example.com", "tickets.example.net"];
const TICKET = "/api/browser-sites/copy/ticket", COPY = "/api/browser-sites/copy";

if (!process.versions.electron) {
  assert.equal(process.platform, "linux", "the made-up profile is encrypted as Chrome does it on Linux");
  const { build } = await import("esbuild");
  const { json } = await import("../server/harness/http.ts");
  const { remoteServer, serverFacts, writeProfile, SECRETS } = await import("../electron/site-copy.test.fixture.mjs");
  const out = process.argv[2] ?? mkdtempSync(join(tmpdir(), "seira-site-copy-evidence-")), scratch = mkdtempSync(join(tmpdir(), "seira-site-copy-run-")), home = join(scratch, "home");
  mkdirSync(out, { recursive: true });
  writeProfile(home, [...SITES.map((site) => `.${site}`), ".google.com", ".paypal.com"]);
  const entry = join(scratch, "site-copy-sender.worker.mjs");
  await build({ entryPoints: [fileURLToPath(new URL("../server/site-copy-sender.worker.ts", import.meta.url))], bundle: true, platform: "node", format: "esm", outfile: entry, logLevel: "error" });

  const cleanup = [() => rmSync(scratch, { recursive: true, force: true })];
  const say = (change = () => {}) => { const facts = serverFacts(); change(facts); return facts; };
  const newBrowser = () => say((facts) => { facts.config.browserEngine.engine = "chrome"; });
  // Read twice in each run: when the window opens, and after Copy.
  const changing = say();
  const first = changing.bots, later = { bots: [...first.bots.slice(0, 2), { ...first.bots[2], browserProfile: "work" }] };
  let reads = 0, tickets = 0;
  Object.defineProperty(changing, "bots", { get: () => ((reads += 1) % 2 ? first : later) });
  // Another bot joins the browser when the sign-ins arrive, after the ticket.
  const joining = say();
  const made = {
    Office: await remoteServer(cleanup),
    Studio: await remoteServer(cleanup, { facts: say((facts) => { delete facts.config.botsBoxed; }) }),
    Workshop: await remoteServer(cleanup, { facts: changing }),
    // The third request to the ticket route in each run is the one that names sites.
    Garage: await remoteServer(cleanup, { answer: (at, _req, res) => at === TICKET && (tickets += 1) % 3 === 0 && (json(res, 403, {}), true) }),
    Cabin: await remoteServer(cleanup, { answer: (at, req) => at === COPY && (req.socket.destroy(), true) }),
    Harbor: await remoteServer(cleanup, { answer: (at, req) => at === COPY && (setTimeout(() => req.socket.destroy(), 1_000), true) }),
    Attic: await remoteServer(cleanup, { facts: newBrowser(), older: true }),
    Annex: await remoteServer(cleanup, { facts: newBrowser() }),
    Cellar: await remoteServer(cleanup),
    Loft: await remoteServer(cleanup, { facts: joining, answer: (at) => { if (at === COPY) joining.bots.bots[2].browserProfile = "work"; return false; } }),
  };
  const servers = Object.entries(made).map(([name, { origin, ca }]) => ({ id: name, name, host: `${name.toLowerCase()}.example.com`, port: new URL(origin).port, ca: name === "Cellar" ? null : ca }));
  writeFileSync(join(scratch, "config.json"), JSON.stringify({ out, entry, servers, profile: join(scratch, "electron") }));
  const child = spawn(createRequire(import.meta.url)("electron"), [fileURLToPath(import.meta.url), FLAG, join(scratch, "config.json")], {
    // A home of its own, and no session bus: the reader must not find a real browser or a real password store.
    env: { PATH: process.env.PATH, DISPLAY: process.env.DISPLAY, XAUTHORITY: process.env.XAUTHORITY, HOME: home, DBUS_SESSION_BUS_ADDRESS: "disabled:" }, stdio: ["ignore", "pipe", "pipe"],
  });
  const printed = [];
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (data) => printed.push(String(data)));
  const watchdog = setTimeout(() => child.kill("SIGKILL"), 180_000);
  const code = await new Promise((resolve) => { child.on("error", () => resolve(1)); child.on("exit", (value) => resolve(value ?? 1)); });
  clearTimeout(watchdog);
  const log = printed.join("");
  for (const undo of cleanup.reverse()) await undo();
  if (code !== 0) console.error(log);
  assert.equal(code, 0, "Electron fixture failed");
  assert.equal(made.Office.written.length, 2 * SITES.length - 2, "two of the three sites, in both themes");
  assert.equal(made.Annex.written.length, SITES.length - 1, "two of the three sites, once");
  assert.equal(["Workshop", "Garage", "Attic", "Cellar", "Loft"].reduce((count, name) => count + made[name].written.length, 0), 0);
  for (const word of [...SECRETS, ...SITES]) assert.ok(!log.includes(word), "the app's output names no sign-in and no site");
  console.log(`${readFileSync(join(out, "receipt.json"), "utf8")}\n${out}`);
} else {
  assert.ok(process.argv.includes(FLAG));
  const config = JSON.parse(readFileSync(process.argv[process.argv.indexOf(FLAG) + 1], "utf8"));
  const { app, BrowserWindow, ipcMain, session, utilityProcess } = await import("electron");
  const { installSiteCopy } = await import("../electron/site-copy-main.mjs");
  const { default: nativeText } = await import("../electron/native-text.cjs");
  app.setPath("userData", config.profile);
  app.commandLine.appendSwitch("force-device-scale-factor", "2");
  app.commandLine.appendSwitch("disable-background-networking");
  app.commandLine.appendSwitch("host-resolver-rules", [...config.servers.map(({ host, port }) => `MAP ${host}:443 127.0.0.1:${port}`), "MAP * ~NOTFOUND", "EXCLUDE 127.0.0.1"].join(","));
  app.on("window-all-closed", () => {});
  void app.whenReady().then(async () => {
    const known = new Set(config.servers.map(({ ca }) => ca?.replace(/\s/g, "")).filter(Boolean));
    session.defaultSession.setCertificateVerifyProc(({ certificate }, done) => done(known.has(certificate.data.replace(/\s/g, "")) ? 0 : -3));
    const told = [];
    let sending = () => {};
    const siteCopy = installSiteCopy({
      app, BrowserWindow, dialog: { showMessageBox: async (message) => { told.push(message); return { response: 0 }; } }, ipcMain, fork: utilityProcess.fork, entry: config.entry, text: nativeText.englishText,
      fetch: (url, init) => { if (url.endsWith(COPY)) sending(); return session.defaultSession.fetch(url, init); },
      servers: () => config.servers.map(({ id, name, host }) => ({ id, name, origin: `https://${host}` })), own: () => true, parent: () => null, dark: () => true,
    });
    const own = () => BrowserWindow.getAllWindows().find((win) => win.webContents.getURL().startsWith("data:"));
    const run = (code) => own().webContents.executeJavaScript(code);
    const title = () => run("document.querySelector('h1').textContent").catch(() => null);
    const until = async (what, holds) => { for (let i = 0; i < 1_500; i++) { if (own() && await holds()) return; await delay(20); } throw new Error(`${what} never came; the window says: ${await run("document.querySelector('main').innerText")}`); };
    const at = (words) => until(words, async () => await title() === words);
    const press = (label) => run(`[...document.querySelectorAll("#foot button")].find((node) => node.textContent === ${JSON.stringify(label)}).click()`);
    const pick = (value) => run(`document.querySelector(${JSON.stringify(`input[value="${value}"]`)}).click()`);
    const text = () => run("document.querySelector('main').innerText");
    const open = async (name) => { own()?.destroy(); assert.equal(siteCopy.open(name), true); await until("the window", async () => Boolean(await title())); };
    const consent = async (name, sites = SITES.slice(0, 2), shoot = async () => {}) => {
      await open(name);
      await at(`Copy signed-in sites to ${name}`);
      await pick("pepper");
      await shoot("1-choose");
      await press("Continue");
      await at("Choose the sites to copy");
      for (const site of sites) await pick(site);
      await shoot("2-sites");
      await press("Continue");
      await at(`Copy ${sites.length} sites to ${name}?`);
      await delay(600);
    };
    const checks = [];
    try {
      for (const [theme, skin] of [["dark", "midnight"], ["light", "daylight"]]) {
        const shoot = async (name) => {
          await delay(150);
          // The virtual display keeps its pointer over the window, where a row under it looks chosen.
          own().webContents.sendInputEvent({ type: "mouseMove", x: 1, y: 1 });
          await delay(50);
          writeFileSync(join(config.out, `${name}-${theme}.png`), (await own().webContents.capturePage()).toPNG());
        };
        siteCopy.skin(skin);
        await consent("Office", undefined, shoot);
        await shoot("3-consent");
        await press("Copy 2 sites");
        await at("Copied 2 sites to Office");
        await shoot("4-done");
        await consent("Studio");
        assert.match(await text(), /can run outside a box/);
        await shoot("5-consent-outside-a-box");
        await consent("Workshop");
        await press("Copy 2 sites");
        await until("the changed consent", async () => /This changed since you read it: the bots that use its browser/.test(await text()));
        await shoot("6-consent-changed");
        for (const [name, end, picture] of [["Garage", "Nothing was copied", "7-refused"], ["Cabin", "The copy may have arrived", "8-unconfirmed"]]) {
          await consent(name);
          await press("Copy 2 sites");
          await at(end);
          await shoot(picture);
        }
        await open("Attic");
        await at("Nothing was copied");
        assert.match(await text(), /Update Seira on Attic, then start again/);
        await shoot("9-older-server");
      }
      checks.push("choice, consent and result with the real reader process and receiving routes", "a refusal", "a connection that stops after the send", "a change while the person reads", "bots outside a box", "an older server with the new browser");

      await consent("Annex");
      await press("Copy 2 sites");
      await at("Copied 2 sites to Annex");
      checks.push("a copy to a server with the new browser");

      await consent("Loft");
      await press("Copy 2 sites");
      await until("the consent that the server asked for", async () => /This changed since you read it: the bots that use its browser/.test(await text()));
      assert.match(await text(), /Pepper, Scout and Iris/);
      checks.push("a bot that joins the browser between the ticket and the import: the server writes nothing and the app asks again");

      await open("Cellar");
      await at("Nothing was copied");
      assert.match(await text(), /certificate of Cellar can't be trusted/);
      checks.push("a certificate that Chromium does not trust");

      assert.deepEqual(await run("[typeof require, typeof process, Object.keys(window.siteCopy).join()]"), ["undefined", "undefined", "act,onView,onTheme"]);
      assert.equal(await run("fetch('https://office.example.com/api/config').then(() => 'loaded', () => 'refused')"), "refused");
      assert.equal(await run("String(window.open('https://office.example.com/'))"), "null");
      const before = own().webContents.getURL();
      await run("location.href = 'https://office.example.com/'").catch(() => {});
      await delay(300);
      assert.equal(own().webContents.getURL(), before);
      checks.push("the page has no Node, loads nothing, opens nothing and goes nowhere");

      // The worst page a server can show: one that reached ipcRenderer itself.
      const hostile = join(config.profile, "hostile.cjs");
      writeFileSync(hostile, "const { contextBridge, ipcRenderer } = require('electron'); contextBridge.exposeInMainWorld('raw', { ask: (what) => ipcRenderer.invoke('site-copy:act', what).then(() => 'done', (error) => error.message) });");
      const page = new BrowserWindow({ show: false, webPreferences: { preload: hostile, sandbox: true, contextIsolation: true } });
      await page.loadURL("https://office.example.com/api/config");
      await consent("Office");
      for (const action of ["copy", "back", "close"]) assert.match(await page.webContents.executeJavaScript(`raw.ask({ do: ${JSON.stringify(action)} })`), /only available in the window that copies sign-ins/);
      assert.equal(await title(), "Copy 2 sites to Office?");
      checks.push("a server's page that calls the channel is refused, and the window stays as it was");

      await consent("Harbor");
      // Killed: forcefullyCrashRenderer makes the computer write a core file first, for up to a minute.
      sending = () => { sending = () => {}; process.kill(own().webContents.getOSProcessId(), "SIGKILL"); };
      await press("Copy 2 sites");
      for (let i = 0; i < 1_500 && !told.length; i++) await delay(20);
      assert.deepEqual(told.map(({ message, buttons }) => [message, buttons]), [["The copy may have arrived", ["Close"]]]);
      assert.match(told[0].detail, /Open Signed-in sites for Pepper there to check/);
      assert.equal(own(), undefined);
      checks.push("a page whose process ends during the send: a message of the app says how it ended");
      writeFileSync(join(config.out, "receipt.json"), JSON.stringify({ passed: true, electron: process.versions.electron, checks, limitations: "The native menus, the places rail, a real browser profile and a real password store are not used." }, null, 2));
      app.exit(0);
    } catch (error) {
      console.error(error);
      app.exit(1);
    }
  });
}
