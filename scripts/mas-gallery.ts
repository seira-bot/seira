import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CAST_CHARACTERS } from "../shared/cast-characters.ts";
import { launchVerificationServer, runControlSeira } from "./control-seira.ts";
import { examples, type Example, type Locale } from "./mas-gallery-data.ts";
import { CHROME_PATH, openHeadlessChrome, type HeadlessPage } from "./testing/headless-chrome.ts";
import { fixtureApi } from "./testing/preview-fixture.ts";

const dist = resolve(import.meta.dirname, "../dist");
const destination = process.argv[2];
assert(destination, "Usage: node --experimental-strip-types scripts/mas-gallery.ts <outputDir>");
assert(existsSync(join(dist, "index.html")), "Run pnpm build before capturing the gallery.");
assert(existsSync(CHROME_PATH), "Set SEIRA_CDP_CHROME to the Chrome executable.");
const model = "demo";
const width = 1280;
const height = 800;
const deviceScaleFactor = 2;

async function withDemoConversations(url: string, bots: Example[], photograph: () => Promise<void>) {
  const api = fixtureApi(url, { headers: { origin: url } });
  assert.equal((await api("GET", "/api/config")).macAppStore, true);
  const key = randomUUID();
  let reply = "";
  const provider = createServer(async (req, res) => {
    if (req.headers.authorization !== "Bearer " + key) return res.writeHead(401).end();
    if (req.url === "/v1/models") {
      return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: model }] }));
    }
    if (req.url !== "/v1/chat/completions") return res.writeHead(404).end();
    let body = "";
    for await (const chunk of req) body += chunk;
    if (JSON.parse(body).stream) {
      const frame = { choices: [{ index: 0, delta: { content: reply }, finish_reason: "stop" }] };
      return res.writeHead(200, { "content-type": "text/event-stream" }).end("data: " + JSON.stringify(frame) + "\n\ndata: [DONE]\n\n");
    }
    const message = { role: "assistant", content: reply };
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [{ message, finish_reason: "stop" }] }));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  try {
    const address = provider.address();
    assert(address && typeof address === "object");
    const endpoint = "http://127.0.0.1:" + address.port + "/v1";
    await api("PATCH", "/api/config", { language: "en", openaiCompat: { url: endpoint } });
    await api("POST", "/api/instances/openaiCompat/model-consent", { url: endpoint });
    await api("PATCH", "/api/config", { openaiCompat: { key, model } });
    await api("POST", "/api/instances/openaiCompat/refresh-models", {});
    const initial = await api("GET", "/api/bots");
    for (const bot of initial.bots) {
      if (bot.defaultBot) await api("PATCH", "/api/bots/" + bot.id, { welcomed: true, sidebarHidden: true });
    }

    for (const example of bots) {
      const character = CAST_CHARACTERS.find(entry => entry.id === example.character);
      assert(character);
      const { id, name, ...look } = character;
      const { bot } = await api("POST", "/api/bots", {
        id: "gallery-" + id, name, title: example.role, section: example.section,
        modelSelection: { instanceId: "openaiCompat", model },
        settings: { ...look, soul: example.instructions },
      });
      const path = "/api/bots/" + bot.id;
      for (const conversation of [...(example.others ?? []), example.main]) {
        const { title } = conversation;
        const thread = conversation === example.main ? bot.threadId :
          (await api("POST", path + "/tasks", { title, select: false })).task.threadId;
        await api("PATCH", path + "/tasks/" + thread, { title });
        const control = (verb: string, ...options: string[]) => runControlSeira(
          [verb, "--url", url, "--bot", bot.id, "--task", thread, ...options], { env: {} },
        );
        for (const [question, answer] of conversation.turns) {
          reply = answer;
          await control("send", "--text", question);
          const result = await control("wait", "--timeout", "20") as { status: string };
          assert.equal(result.status, "settled", title);
          const { messages } = await control("messages", "--limit", "20") as { messages: { text?: string }[] };
          assert(messages.some(message => message.text === answer), "Missing provider reply for " + title);
        }
      }
      await api("PATCH", path, { unread: false });
    }
    await photograph();
  } finally {
    const closed = once(provider, "close");
    provider.close();
    provider.closeAllConnections();
    await closed;
  }
}

async function capture(page: HeadlessPage, url: string, output: string, example: Example) {
  const skin = example.view === "02-organize" ? "midnight" : "meadow";
  const preferences = {
    "seira-analytics-opt-out": "1",
    "seira-email-gate": "skipped",
    "seira-advanced-mode": "0",
    "seira-side-panel-open": "none",
    "seira-simple-mode-prompt": "1",
    "teams-2026-11": "1",
    "grok-move-2026-11": "1",
    "whats-new-2026-11": "1",
    "github-star-dismissed": "1",
    "seira-skin": skin,
  };
  const { identifier } = await page.send("Page.addScriptToEvaluateOnNewDocument", {
    source: "Object.assign(localStorage, " + JSON.stringify(preferences) + ")",
  });
  const navigation = await page.send("Page.navigate", { url });
  assert(!navigation.errorText, navigation.errorText);
  await page.until("document.documentElement.dataset.skin === " + JSON.stringify(skin), 15_000);
  await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
  const click = async (selector: string) => {
    const element = "document.querySelector(" + JSON.stringify(selector) + ")";
    await page.until(element + "?.getClientRects().length", 15_000);
    await page.evaluate(element + ".click()");
  };
  await click('[data-sidebar-bot-row="gallery-' + example.character + '"]');
  const lastQuestion = example.main.turns.at(-1)![0];
  await page.until("document.querySelector('main[data-look=chat]')?.innerText.includes(" + JSON.stringify(lastQuestion) + ")");
  await page.until("document.querySelectorAll('main [data-look=message-bot]').length >= " + example.main.turns.length);
  if (example.view === "02-organize") {
    await click("button[data-chathead-pill],[data-chathead-pill] button");
    await click("[data-panel-tab=details]");
    await page.until("document.querySelectorAll('[data-conversation]').length >= 3");
  } else if (example.view === "03-instructions") {
    await click("button[data-chathead-pill],[data-chathead-pill] button");
    await click("[data-panel-gear]");
    await click("[data-panel-edit=soul]");
    await page.until("document.querySelector('[data-panel-row=soul] textarea')?.value === " + JSON.stringify(example.instructions));
  }
  await page.evaluate("document.fonts.ready.then(() => true)");
  await delay(800);
  assert.equal(await page.evaluate("navigator.platform"), "MacIntel");
  assert.equal(await page.evaluate("document.body.innerText.includes('Ctrl K')"), false);
  await page.until("![...document.querySelectorAll('[role=dialog]:not(#bot-panel),[role=alertdialog]')].some(el => el.getClientRects().length)", 3000);
  const png = await page.capture();
  assert.equal(png.readUInt32BE(16), width * deviceScaleFactor);
  assert.equal(png.readUInt32BE(20), height * deviceScaleFactor);
  const file = join(output, example.view + ".png");
  writeFileSync(file, png);
  console.log(file);
}

async function gallery(locale: Locale) {
  const output = resolve(destination!, locale);
  const bots = examples(locale);
  const fixture = await launchVerificationServer({ SEIRA_MAC_APP_STORE: "1" }, undefined, undefined, undefined, undefined, undefined, [], dist);
  const { url, dataDir } = fixture.info;
  try {
    await withDemoConversations(url, bots, async () => {
      const profile = join(dataDir, "chrome");
      mkdirSync(profile);
      const page = await openHeadlessChrome(profile, true);
      try {
        await page.send("Page.enable");
        await page.send("Network.enable");
        const { userAgent } = await page.send("Browser.getVersion");
        await page.send("Emulation.setUserAgentOverride", {
          userAgent: userAgent.replace(/\([^)]+\)/, "(Macintosh; Intel Mac OS X 10_15_7)"),
          platform: "MacIntel",
        });
        await page.send("Network.setBlockedURLs", { urls: ["https://*", "wss://*"] });
        await page.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor, mobile: false });
        await page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
        mkdirSync(output, { recursive: true });
        for (const bot of bots) {
          if (!bot.view) continue;
          console.log("Capture", locale, bot.view);
          try {
            await capture(page, url, output, bot);
          } catch (error) {
            writeFileSync(join(output, "diagnostic.png"), await page.capture());
            throw error;
          }
        }
      } finally {
        page.close();
      }
    });
  } finally {
    await fixture.close();
  }
}

for (const locale of ["en-US", "id"] as const) await gallery(locale);
