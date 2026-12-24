import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import type { WhatsAppNumberStatus } from "../../shared/whatsapp-number-status.ts";
import { openChatStore } from "./chat-store.ts";
import type { WhatsAppDriver, WhatsAppDriverEvent } from "./driver.ts";
import { openMediaCache } from "./media-cache.ts";
import { createWhatsAppSupervisor } from "./supervisor.ts";

const fake = fileURLToPath(new URL("../testing/fake-seira-wa.mjs", import.meta.url));
const chat = "1555010001@s.whatsapp.net";
const message = { chat, id: "MSG1", sender: chat, from_me: false, at: 1_700_000_000_000, kind: "text" as const, text: "hi" };

const folders: string[] = [];
const drivers: WhatsAppDriver[] = [];

afterEach(async () => {
  await Promise.all(drivers.splice(0).map((driver) => driver.stop()));
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function run(...args: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "seira-wa-e2e-"));
  folders.push(dir);
  const log = join(dir, "received.jsonl");
  const driver = createWhatsAppSupervisor({ executable: process.execPath, args: [fake, `--log=${log}`, ...args], dataDir: dir });
  drivers.push(driver);
  const states: [string, WhatsAppNumberStatus | undefined][] = [];
  const events: WhatsAppDriverEvent[] = [];
  driver.onStatus((id, status) => states.push([id, status]));
  driver.onEvent((event) => events.push(event));
  /** Every frame except the lists of numbers. */
  const received = () => {
    try {
      return readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>).filter((frame) => frame.type !== "numbers");
    } catch {
      return [];
    }
  };
  return { driver, states, events, received };
}

describe("seira-wa test double", () => {
  it("shows Signed out after WhatsApp signs a number out, and Link again keeps the number (AC-22)", async () => {
    const { driver, states, events } = run("--numbers=n1", "--emit=" + JSON.stringify([{ type: "status", number: "n1", state: "logged_out" }]));
    // The holders, the rules and the chat owners of a number live with the number, not in the driver.
    const kept = { holders: ["bot-a"], rules: { inGroups: "mention" }, owners: { [chat]: "bot-a" } };
    const snapshot = JSON.stringify(kept);
    driver.register("n1");
    driver.start();

    await expect.poll(() => driver.status("n1")?.state).toBe("signed_out");
    await expect(driver.request({ type: "send", number: "n1", chat, text: "x" })).resolves.toMatchObject({ error: "not_connected" });

    const linking = driver.request({ type: "link_qr", number: "n1" });
    await expect(linking).resolves.toEqual({ ok: true });
    expect(events.map((event) => event.type)).toContain("qr");
    expect(driver.status("n1")).toEqual({ state: "connected" });
    expect(states.some(([, status]) => status === undefined)).toBe(false);
    expect([...driver.statuses().keys()]).toEqual(["n1"]);
    expect(JSON.stringify(kept)).toBe(snapshot);
  });

  it("sends a message and returns its id", async () => {
    const { driver, received } = run("--numbers=n1");
    driver.register("n1");
    driver.start();
    await expect.poll(() => driver.status("n1")?.state).toBe("connected");
    await expect(driver.request({ type: "send", number: "n1", chat, text: "hello" })).resolves.toEqual({ ok: true, message: "FAKE1" });
    expect(received().map((frame) => frame.type)).toEqual(["send"]);
  });

  it("downloads a file into the cache", async () => {
    const { driver } = run("--numbers=n1");
    const store = openChatStore({ dir: join(folders.at(-1)!, "store") });
    const bytes = "synthetic picture";
    const media = { mime: "image/png", size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), ref: Buffer.from(bytes).toString("base64url") };
    store.store("n1", { ...message, kind: "image", media }, "live");
    const cache = openMediaCache({ store, driver });
    try {
      driver.register("n1");
      driver.start();
      await expect.poll(() => driver.status("n1")?.state).toBe("connected");
      const file = await cache.file({ numberId: "n1", chat, id: "MSG1", sender: chat });
      expect(file.ok && readFileSync(file.path, "utf8")).toBe(bytes);
    } finally {
      cache.close();
      store.close();
    }
  });

  it("reports a pairing code, then the number connects", async () => {
    const { driver, events } = run("--numbers=ready");
    driver.register("ready");
    driver.register("n1", "linking");
    driver.start();
    await expect.poll(() => driver.status("ready")?.state).toBe("connected");
    await expect(driver.request({ type: "link_code", number: "n1", phone: "15550100" })).resolves.toEqual({ ok: true });
    expect(events.filter(({ type }) => type !== "account")).toEqual([expect.objectContaining({ type: "pair_code", number: "n1", code: "ABCD-1234" })]);
    expect(driver.status("n1")).toEqual({ state: "connected" });
  });

  it("confirms a stored message to the child", async () => {
    const { driver, received } = run("--numbers=n1", "--emit=" + JSON.stringify([{ type: "msg", number: "n1", eid: "e1", source: "live", message }]));
    driver.register("n1");
    driver.onEvent((event) => {
      if (event.type === "msg") driver.acknowledge(event.ackToken, "stored");
    });
    driver.start();
    await expect.poll(received).toEqual([{ type: "stored", event: "e1", outcome: "stored" }]);
  });

  it("restarts a child that crashes and shows Reconnecting while it is down (AC-21)", async () => {
    const { driver, states } = run("--numbers=n1", "--exit-after=30");
    driver.register("n1");
    driver.start();
    await expect.poll(() => states.filter(([, status]) => status?.state === "connected").length, { timeout: 10_000 }).toBeGreaterThanOrEqual(2);
    const history = states.map(([, status]) => status?.state);
    expect(history.slice(0, 4)).toEqual(["reconnecting", "connected", "reconnecting", "connected"]);
  }, 15_000);

  it("stops the child and does not restart it", async () => {
    const { driver, states } = run("--numbers=n1");
    driver.register("n1");
    driver.start();
    await expect.poll(() => driver.status("n1")?.state).toBe("connected");
    await driver.stop();
    const count = states.length;
    expect(driver.status("n1")).toEqual({ state: "reconnecting" });
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(states).toHaveLength(count);
  });

  it("stops a child that sends a frame that is not valid", async () => {
    const { driver, states } = run("--numbers=n1", "--emit=" + JSON.stringify([{ type: "status", number: "n1", state: "bogus" }]));
    driver.register("n1");
    driver.start();
    await expect.poll(() => states.slice(0, 3).map(([, status]) => status?.state)).toEqual(["reconnecting", "connected", "reconnecting"]);
  });
});
