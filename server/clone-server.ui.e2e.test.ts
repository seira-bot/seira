// The clone screen in a real browser, on a phone's width and on a computer's, against a real server whose clone is played:
// clone-move/clone-servers.e2e.test.ts has the clone itself. Runs where a Chromium and playwright-core are named:
//   SEIRA_UI_CHROMIUM=<chrome or headless shell> SEIRA_UI_PLAYWRIGHT_CORE=<playwright-core dir> SEIRA_UI_DIST=<vite build dir>
//   [SEIRA_UI_SHOTS=<folder for screenshots>] vitest run server/clone-server.ui.e2e.test.ts
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { WELCOME_VERSION } from "../electron/onboarding-record.mjs";
import { launchVerificationServer } from "../scripts/control-seira.ts";
import type { CloneSourceView } from "../shared/clone.ts";

const { SEIRA_UI_CHROMIUM: chromiumPath, SEIRA_UI_PLAYWRIGHT_CORE: playwrightPath, SEIRA_UI_DIST: dist, SEIRA_UI_SHOTS: shots } = process.env;
const ready = Boolean(chromiumPath && playwrightPath && dist);
const WIDTHS = [{ name: "phone", width: 390, height: 844 }, { name: "computer", width: 1200, height: 860 }];
const ADDRESS = "https://a-rather-long-name-for-a-new-server.studio.example.com";
const base: CloneSourceView = { operation: "op", state: "reserved", address: ADDRESS, target: "staged", waitsFor: ["2 bots"], copy: null, needs: [] };
const frozen: CloneSourceView = { ...base, state: "frozen", waitsFor: [] };

let fixture: Awaited<ReturnType<typeof launchVerificationServer>>;
let browser: any;

beforeAll(async () => {
  if (!ready) return;
  vi.spyOn(console, "log").mockImplementation(() => {});
  fixture = await launchVerificationServer(process.env, undefined, undefined, undefined, undefined, { scripted: true }, [], dist);
  const { chromium } = createRequire(join(playwrightPath!, "package.json"))("playwright-core");
  browser = await chromium.launch({ executablePath: chromiumPath, headless: true, args: ["--use-mock-keychain"] });
  if (shots) mkdirSync(shots, { recursive: true });
}, 90_000);
afterAll(async () => {
  await browser?.close();
  await fixture?.close();
  vi.restoreAllMocks();
});

it.skipIf(!ready).each(WIDTHS)("goes from the form to the finished clone on a $name's width, with nothing cut off", async ({ name, width, height }) => {
  const { url } = fixture.info;
  await fetch(`${url}/api/config`, { method: "PUT", headers: { "content-type": "application/json", origin: url }, body: JSON.stringify({ onboarding: { completedAt: new Date().toISOString(), version: WELCOME_VERSION } }) });
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2 });
  await context.addInitScript(() => { localStorage.setItem("seira-advanced-mode", "1"); });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  let clone: CloneSourceView | null = null;
  await page.route("**/api/clone**", (route: any) => {
    if (route.request().url().endsWith("/reserve")) clone = base;
    return route.fulfill({ json: { clone, passkey: "ready" } });
  });
  await page.goto(url);
  const list = page.getByRole("button", { name: "Open bot list" }), you = page.getByRole("button", { name: /^You/ }).last();
  // A first visit opens with the tour or a note, which can come late.
  await expect.poll(async () => {
    await page.keyboard.press("Escape");
    try {
      if (width < 768 && await list.isVisible()) await list.click({ timeout: 1_000 });
      await you.click({ timeout: 1_000 });
      return true;
    } catch { return false; }
  }, { timeout: 30_000 }).toBe(true);
  await page.getByText("Settings", { exact: true }).first().click();
  await page.getByText("Import & export", { exact: true }).first().click();
  const section = page.locator('[data-settings-block="clone"]');
  const look = async (shot: string, says: string) => {
    await section.getByText(says).first().waitFor({ timeout: 15_000 });
    await section.scrollIntoViewIfNeeded();
    const cut = await section.evaluate((box: any, screen: number) => [box, ...box.querySelectorAll("*")]
      .filter((one: any) => { const at = one.getBoundingClientRect(); return at.width > 0 && (at.right > screen + 0.5 || at.left < -0.5 || (one.tagName !== "INPUT" && one.scrollWidth > one.clientWidth + 1 && one.clientWidth > 0 && one.ownerDocument.defaultView.getComputedStyle(one).display !== "inline")); })
      .map((one: any) => `${one.tagName}: ${one.textContent.slice(0, 60)}`), width);
    expect(cut, shot).toEqual([]);
    if (shots) await page.screenshot({ path: join(shots, `${name}-${shot}.png`) });
  };
  await look("start", "Move to a new server");
  await section.getByRole("button", { name: "Clone…" }).click();
  await page.locator("[data-clone-address]").fill(ADDRESS);
  await page.locator("[data-clone-code]").fill("ABCD-EFGH-JKLM");
  if (shots) await page.screenshot({ path: join(shots, `${name}-form.png`) });
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await look("ready", "Nothing has stopped yet");
  await section.getByRole("button", { name: "Stop and copy…" }).click();
  await page.getByRole("alertdialog").waitFor();
  if (shots) await page.screenshot({ path: join(shots, `${name}-ask.png`) });
  await page.waitForTimeout(700);
  clone = { ...frozen, copy: { step: "send", sent: 1.2 * 1024 ** 3, total: 3.4 * 1024 ** 3 } };
  await page.getByRole("alertdialog").getByRole("button", { name: "Stop and copy" }).click();
  await look("copying", "Sending the copy");
  clone = { ...frozen, problem: `This server couldn't make the copy of its data: 1 item cannot be backed up. Fix it and try again:\n- Cannot read file: workspaces/${"long-folder-name-".repeat(5)}/notes.txt`, canLeaveOut: true };
  await look("stopped", "Go on without these files");
  clone = { ...frozen, target: "committed", committed: true, needs: [{ kind: "routines-on", count: 3 }, { kind: "webhooks-on", count: 1 }] };
  await section.getByRole("button", { name: "Go on", exact: true }).click();
  await look("done", "This server stands still");
  await context.close();
}, 120_000);
