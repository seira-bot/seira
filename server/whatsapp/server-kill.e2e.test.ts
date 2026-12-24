// The server process ends without warning between the store and its answer, as in a crash or a power cut.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";

import { hostTimeout } from "../testing/host-timeout.ts";
import { openChatStore } from "./chat-store.ts";

const ANN = "1555010001@s.whatsapp.net";
const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);

/** A process with the real store, supervisor and pipes. `die` ends it inside `store`, `end` after the answer. */
const server = (how: "die before" | "die after" | "end") => `
  import { openChatStore } from ${url("./chat-store.ts")};
  import { attachChatStore } from ${url("./store-events.ts")};
  import { createWhatsAppSupervisor } from ${url("./supervisor.ts")};
  const [dir, ...args] = process.argv.slice(1);
  const chats = openChatStore({ dir });
  const die = () => { process.kill(process.pid, "SIGKILL"); for (;;); };
  const store = (...message) => {
    if (${how === "die before"}) die();
    const result = chats.store(...message);
    if (${how === "die after"}) die();
    return result;
  };
  const driver = createWhatsAppSupervisor({ executable: process.execPath, args, dataDir: dir });
  attachChatStore({ ...driver, acknowledge: (...answer) => {
    const sent = driver.acknowledge(...answer);
    void driver.stop().then(() => chats.close());
    return sent;
  } }, { ...chats, store });
  driver.register("n1");
  driver.start();
`;

it.each([
  ["before a message is stored", "die before", "stored"],
  ["after a message is stored and before the program hears it", "die after", "duplicate"],
] as const)("a kill of the server %s loses nothing: the message arrives again and is there once (AC-29)", async (_name, how, outcome) => {
  const folder = mkdtempSync(join(tmpdir(), "seira-wa-kill-"));
  folders.push(folder);
  const dir = join(folder, "wa"), log = join(folder, "received.jsonl"), unconfirmed = join(folder, "unconfirmed.json");
  const event = { type: "msg", number: "n1", eid: "e1", source: "live", message: { chat: ANN, id: "A1", sender: ANN, from_me: false, at: Date.now(), kind: "text", text: "hello" } };
  const program = [fileURLToPath(new URL("../testing/fake-seira-wa.mjs", import.meta.url)), "--numbers=n1", `--unconfirmed=${unconfirmed}`, `--log=${log}`, `--emit=${JSON.stringify([event])}`];
  const run = (what: Parameters<typeof server>[0]) => new Promise<{ code: number | null; signal: string | null; errors: string }>((done) => {
    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "--input-type=module", "--eval", server(what), dir, ...program], { stdio: ["ignore", "ignore", "pipe"] });
    let errors = "";
    child.stderr.on("data", (chunk) => { errors += chunk; });
    child.on("close", (code, signal) => done({ code, signal, errors }));
  });
  const answers = () => readFileSync(log, "utf8").trim().split("\n").map((row) => JSON.parse(row) as { type: string; outcome?: string }).filter(({ type }) => type === "stored").map((row) => row.outcome);

  const killed = await run(how);
  expect(killed.errors).toBe("");
  // Windows has no signals: a killed process has only an exit code there.
  if (process.platform === "win32") expect(killed.code).not.toBe(0);
  else expect(killed.signal).toBe("SIGKILL");
  // The program is its own process and ends after the server: it still reads the one frame that it got, and logs it.
  await expect.poll(() => existsSync(log) && readFileSync(log, "utf8").endsWith("\n"), { timeout: hostTimeout(10_000) }).toBe(true);
  expect(answers()).toEqual([]);
  expect(JSON.parse(readFileSync(unconfirmed, "utf8"))).toHaveLength(1);

  expect(await run("end")).toEqual({ code: 0, signal: null, errors: "" });
  expect(answers()).toEqual([outcome]);
  expect(JSON.parse(readFileSync(unconfirmed, "utf8"))).toEqual([]);
  const chats = openChatStore({ dir });
  try {
    expect(chats.messages("n1", ANN).map(({ id, text }) => [id, text])).toEqual([["A1", "hello"]]);
    // No bot has got it yet.
    expect(chats.delivery.dueChats()).toEqual([{ numberId: "n1", chat: ANN }]);
  } finally {
    chats.close();
  }
}, hostTimeout(30_000));
