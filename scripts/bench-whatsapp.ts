// Measures the native WhatsApp: the size of chats.db, how long the import of older chats takes and how long it holds up
// the event loop, and the memory of the helper process. Synthetic data in a temporary directory, with no WhatsApp account.
//
//   node --experimental-strip-types scripts/bench-whatsapp.ts [CHATSxMESSAGES ...] [--helper]
//
// Without a shape it imports 1000x20 and 1000x100, in under a minute. `--helper` also builds the helper and runs it
// against the WhatsApp server of its tests. It needs Linux and Rust. That part takes two minutes, and the first build more.
import { type ChildProcess, execFile, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { arch, cpus, platform, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { WA_MAX_HISTORY_BATCH, type WaMessage } from "../shared/whatsapp-wire.ts";

const NUMBER = "n1";
const self = fileURLToPath(import.meta.url);
const row = (value: object) => console.log(JSON.stringify(value));
const mb = (bytes: number) => Number((bytes / 1024 ** 2).toFixed(1));
const ms = (value: number) => Number(value.toFixed(1));

/** The same numbers on every run, so two runs import the same chats. */
function sequence(seed: number): () => number {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}

/** One chat in ten is a group. One message in ten has a file. A text has 1 to 25 made-up words. */
function* messages(chats: number, perChat: number): Generator<WaMessage> {
  const random = sequence(1);
  const words = Array.from({ length: 8_000 }, () => Array.from({ length: 2 + Math.floor(random() * 9) }, () => String.fromCharCode(97 + Math.floor(random() * 26))).join(""));
  const hash = () => Array.from({ length: 64 }, () => Math.floor(random() * 16).toString(16)).join("");
  for (let c = 0; c < chats; c++) {
    const isGroup = c % 10 === 0;
    const chat = isGroup ? `12036300000${String(c).padStart(7, "0")}@g.us` : `15550${String(c).padStart(6, "0")}@s.whatsapp.net`;
    for (let m = 0; m < perChat; m++) {
      const mine = random() < 0.4;
      const text = Array.from({ length: 1 + Math.floor(random() ** 2 * 25) }, () => words[Math.floor(random() ** 2 * words.length)]).join(" ");
      yield {
        chat, id: `3EB0${String(c).padStart(8, "0")}${String(m).padStart(8, "0")}`, from_me: mine, at: 1_700_000_000_000 + (c * perChat + m) * 1_000,
        sender: mine ? "15559999999@s.whatsapp.net" : isGroup ? `15551${String(Math.floor(random() * 20)).padStart(6, "0")}@s.whatsapp.net` : chat,
        ...(random() < 0.1 ? { kind: "image", text, media: { mime: "image/jpeg", size: 180_000, sha256: hash(), ref: hash() } } : { kind: "text", text }),
      };
    }
  }
}

/** Stands in for the helper: it sends one batch, and the next one after the server stored it. */
async function feed(chats: number, perChat: number): Promise<void> {
  const send = (frame: object) => process.stdout.write(`${JSON.stringify(frame)}\n`);
  const answers = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
  const next = async (type: string) => {
    for (;;) {
      const line = await answers.next();
      if (line.done) process.exit(0);
      const frame = JSON.parse(line.value) as { type: string; outcome?: string };
      if (frame.type === type) return frame;
    }
  };
  send({ type: "hello", version: 1 });
  await next("numbers");
  const all = messages(chats, perChat), total = chats * perChat;
  for (let sent = 0; sent < total; ) {
    const batch = Array.from({ length: Math.min(WA_MAX_HISTORY_BATCH, total - sent) }, () => all.next().value as WaMessage);
    sent += batch.length;
    send({ type: "history", number: NUMBER, eid: `h${sent}`, messages: batch, last: sent === total });
    if ((await next("stored")).outcome !== "stored") throw new Error("A batch was not stored.");
  }
  await next("shutdown");
  process.exit(0);
}

/** The real supervisor, wire checks, store and import, as in the server. */
async function measureImport(chats: number, perChat: number): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "seira-whatsapp-bench-"));
  process.env.SEIRA_DATA_DIR = directory;
  const { openChatStore } = await import("../server/whatsapp/chat-store.ts");
  const { attachChatStore } = await import("../server/whatsapp/store-events.ts");
  const { createWhatsAppSupervisor } = await import("../server/whatsapp/supervisor.ts");
  const dir = join(directory, "wa");
  const store = openChatStore({ dir });
  const driver = createWhatsAppSupervisor({ executable: process.execPath, args: ["--disable-warning=ExperimentalWarning", "--experimental-strip-types", self, "--feed", `${chats}x${perChat}`], dataDir: dir, onProblem: (code) => { throw new Error(code); } });
  try {
    const loop = monitorEventLoopDelay({ resolution: 1 });
    let started = 0;
    await new Promise<void>((done) => {
      driver.onEvent((event) => {
        if (event.type !== "history" || started) return;
        started = performance.now();
        loop.enable();
      });
      attachChatStore(driver, store, { onImported: (_number, last) => { if (last) done(); } });
      driver.register(NUMBER, "reconnecting");
      driver.start();
    });
    const importMs = performance.now() - started;
    loop.disable();
    const count = chats * perChat;
    const words = store.messages(NUMBER, `15550${"1".padStart(6, "0")}@s.whatsapp.net`)[0]?.text ?? "";
    const at = performance.now();
    store.search(NUMBER, words.split(" ")[0]!);
    const searchMs = performance.now() - at;
    const walBytes = existsSync(`${store.file}-wal`) ? statSync(`${store.file}-wal`).size : 0;
    store.close();
    const bytes = statSync(store.file).size;
    row({
      chats, messages: count, chatsDbMb: mb(bytes), walMbBeforeClose: mb(walBytes), bytesPerMessage: Math.round(bytes / count),
      importSeconds: Number((importMs / 1_000).toFixed(2)), messagesPerSecond: Math.round(count / (importMs / 1_000)),
      eventLoopDelayMs: { p50: ms(loop.percentile(50) / 1e6), p99: ms(loop.percentile(99) / 1e6), max: ms(loop.max / 1e6) }, searchMs: ms(searchMs),
    });
  } finally {
    await driver.stop();
    rmSync(directory, { recursive: true, force: true });
  }
}

const residentKb = (pid: number) => Number(/^VmRSS:\s+(\d+)/mu.exec(readFileSync(`/proc/${pid}/status`, "utf8"))![1]);

async function idleHelper(program: string): Promise<number> {
  const directory = mkdtempSync(join(tmpdir(), "seira-whatsapp-bench-"));
  let child: ChildProcess | undefined;
  try {
    child = spawn(program, { env: { SEIRA_WA_DATA_DIR: directory }, stdio: ["pipe", "ignore", "inherit"] });
    await delay(3_000);
    return residentKb(child.pid!);
  } finally {
    child?.kill();
    rmSync(directory, { recursive: true, force: true });
  }
}

/** The helper itself without a number, and what 1, 3 and 10 connected numbers add to a process that runs the same code. */
async function measureHelper(): Promise<void> {
  if (platform() !== "linux") return row({ helper: "not measured: it reads the memory from /proc, so it needs Linux" });
  const crate = fileURLToPath(new URL("../seira-wa", import.meta.url));
  const cargo = (...args: string[]) => execFileSync("cargo", args, { cwd: crate, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 64 << 20 });
  const live = ["test", "--release", "--locked", "--features", "client", "--test", "live"];
  cargo("build", "--release", "--locked", "--features", "client");
  cargo(...live, "--no-run");
  const { target_directory: target } = JSON.parse(cargo("metadata", "--format-version=1", "--no-deps", "--locked")) as { target_directory: string };
  const idleKb = await idleHelper(join(target, "release", "seira-wa"));
  row({ helper: "without a number", residentMb: mb(idleKb * 1_024) });
  // Each link takes about 10 seconds against the server of the tests, so the three processes run side by side.
  const measured = await Promise.all([1, 3, 10].map(async (numbers) => {
    const { stdout } = await promisify(execFile)("cargo", [...live, "memory_of_connected_numbers", "--", "--ignored", "--exact", "--nocapture"], { cwd: crate, env: { ...process.env, SEIRA_WA_NUMBERS: String(numbers) } });
    return JSON.parse(/\{"[^\n]*\}/u.exec(stdout)![0]) as { numbers: number; beforeKb: number; afterKb: number };
  }));
  for (const { numbers, beforeKb, afterKb } of measured) row({ helper: `${numbers} connected`, addedMb: mb((afterKb - beforeKb) * 1_024), residentMb: mb((idleKb + afterKb - beforeKb) * 1_024) });
}

const args = process.argv.slice(2);
const shapeOf = (shape: string) => shape.split("x").map(Number) as [number, number];
const shapes = args.filter((arg) => /^[1-9]\d*x[1-9]\d*$/u.test(arg));
if (args[0] === "--feed") await feed(...shapeOf(args[1]!));
else if (args[0] === "--import") await measureImport(...shapeOf(args[1]!));
else {
  row({ benchmark: "whatsapp", node: process.version, platform: platform(), arch: arch(), cpu: cpus()[0]?.model, cores: cpus().length, memoryGb: Math.round(totalmem() / 1024 ** 3) });
  // Each import has its own process, so the memory and the caches of one do not change the next.
  for (const shape of shapes.length > 0 ? shapes : ["1000x20", "1000x100"]) execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", "--experimental-strip-types", self, "--import", shape], { stdio: "inherit" });
  if (args.includes("--helper")) await measureHelper();
}
