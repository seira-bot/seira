import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { WA_MAX_FRAME_BYTES } from "../../shared/whatsapp-wire.ts";
import type { WhatsAppDriver, WhatsAppDriverEvent, WhatsAppEventToken, WhatsAppStoreEvent } from "./driver.ts";
import {
  createWhatsAppSupervisor,
  minimalChildEnv,
  waBackoffMs,
  WA_MAX_PENDING_REQUESTS,
  WA_MAX_UNANSWERED_EVENTS,
} from "./supervisor.ts";

const chat = "1555010001@s.whatsapp.net";
const message = { chat, id: "MSG1", sender: chat, from_me: false, at: 1_700_000_000_000, kind: "text", text: "hi" };

class FakeStdin extends EventEmitter {
  writable = true;
  destroyed = false;
  writableLength = 0;
  /** The error that the next write reports to its callback, after the call returned. */
  failNextWrite: Error | undefined;
  private readonly owner: FakeChild;
  constructor(owner: FakeChild) {
    super();
    this.owner = owner;
  }
  write(line: string, callback?: (error?: Error | null) => void) {
    const frame = JSON.parse(line) as { type: string; numbers: string[] };
    if (frame.type === "numbers") this.owner.lists.push(frame.numbers);
    else this.owner.written.push(line);
    const error = this.failNextWrite;
    this.failNextWrite = undefined;
    if (callback) queueMicrotask(() => callback(error ?? null));
    return true;
  }
  end() {
    this.owner.stdinEnded = true;
  }
}

class FakeChild extends EventEmitter {
  /** Node leaves `pid` undefined when a child never started. */
  pid: number | undefined = 4242;
  /** When set, `kill` throws it, as a kill that fails does. */
  killError: Error | undefined;
  stdout = new EventEmitter();
  /** Every frame except the lists of numbers. */
  written: string[] = [];
  lists: string[][] = [];
  signals: (string | number | undefined)[] = [];
  stdinEnded = false;
  stdin = new FakeStdin(this);
  kill(signal?: string | number) {
    this.signals.push(signal);
    if (this.killError) throw this.killError;
    return true;
  }
  say(frame: unknown) {
    this.stdout.emit("data", Buffer.from(`${typeof frame === "string" ? frame : JSON.stringify(frame)}\n`));
  }
  end() {
    this.emit("close", 1, null);
  }
  frames() {
    return this.written.map((line) => JSON.parse(line) as Record<string, unknown>);
  }
}

function setup(options: Partial<Parameters<typeof createWhatsAppSupervisor>[0]> = {}) {
  const children: FakeChild[] = [];
  const problems: string[] = [];
  const spawn = vi.fn(() => {
    const child = new FakeChild();
    children.push(child);
    return child as unknown as ChildProcess;
  });
  const driver = createWhatsAppSupervisor({
    executable: "/opt/seira/tools/whatsapp/1/seira-wa",
    dataDir: "/data/wa",
    spawn,
    baseEnv: {},
    onProblem: (code) => problems.push(code),
    ...options,
  });
  return { driver, children, problems, spawn };
}

function start(options: Parameters<typeof setup>[0] = {}) {
  const context = setup(options);
  context.driver.start();
  const child = context.children[0]!;
  child.say({ type: "hello", version: 1 });
  return { ...context, child };
}

function connect(driver: WhatsAppDriver, child: FakeChild, number = "n1") {
  driver.register(number);
  child.say({ type: "status", number, state: "connected" });
}

/** The `ackToken` of the next event with an `eid` that the driver gives out. */
function tokens(driver: WhatsAppDriver) {
  const seen: WhatsAppEventToken[] = [];
  driver.onEvent((event) => {
    if ("ackToken" in event) seen.push((event as WhatsAppStoreEvent).ackToken);
  });
  return seen;
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("the numbers that the child may connect", () => {
  it("go to the child first, and again after each change", () => {
    const { driver, children, child: first } = start();
    expect(first.lists).toEqual([[]]);
    driver.register("n1");
    driver.register("n2", "linking");
    driver.register("n2");
    driver.unregister("n1");
    driver.unregister("n1");
    expect(first.lists.slice(1)).toEqual([["n1"], ["n1", "n2"], ["n2"]]);

    first.end();
    driver.register("n3");
    vi.advanceTimersByTime(1000);
    const second = children[1]!;
    expect(second.lists).toEqual([]);
    second.say({ type: "hello", version: 1 });
    expect(second.lists).toEqual([["n2", "n3"]]);
    expect(first.lists).toHaveLength(4);
  });

  it("do not wait for room in the pipe, so a removed number ends", () => {
    const { driver, child } = start();
    connect(driver, child);
    child.stdin.writableLength = 5 << 20;
    driver.unregister("n1");
    expect(child.lists.at(-1)).toEqual([]);
  });

  it("are without an id that no frame can name", () => {
    const { driver, child, problems } = start();
    driver.register("not a number id");
    driver.register("n1");
    expect(child.lists.at(-1)).toEqual(["n1"]);
    expect(problems).toEqual([]);
  });
});

describe("restart with backoff (AC-21)", () => {
  it("waits 1, 2, 4 ... 60 seconds between restarts and keeps a connected number reconnecting", () => {
    expect([0, 1, 2, 3, 4, 5, 6, 7, 30].map(waBackoffMs)).toEqual([1000, 2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000, 60_000]);

    const { driver, children, spawn, child } = start();
    connect(driver, child);
    expect(driver.status("n1")).toEqual({ state: "connected" });

    let last = child;
    for (const delay of [1000, 2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000]) {
      last.end();
      expect(driver.status("n1")).toEqual({ state: "reconnecting" });
      const before = spawn.mock.calls.length;
      vi.advanceTimersByTime(delay - 1);
      expect(spawn.mock.calls.length).toBe(before);
      vi.advanceTimersByTime(1);
      expect(spawn.mock.calls.length).toBe(before + 1);
      expect(driver.status("n1")).toEqual({ state: "reconnecting" });
      last = children.at(-1)!;
    }
  });

  it("starts the backoff again after a run that lasted", () => {
    const { driver, children, spawn, child } = start({ stableMs: 60_000 });
    connect(driver, child);
    child.end();
    vi.advanceTimersByTime(1000);
    const second = children[1]!;
    second.say({ type: "hello", version: 1 });
    second.end();
    vi.advanceTimersByTime(1999);
    expect(spawn).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1);
    expect(spawn).toHaveBeenCalledTimes(3);

    const third = children[2]!;
    third.say({ type: "hello", version: 1 });
    vi.advanceTimersByTime(60_000);
    third.end();
    vi.advanceTimersByTime(1000);
    expect(spawn).toHaveBeenCalledTimes(4);
  });

  it("keeps a signed out number signed out and a linking number linking", () => {
    const { driver, child } = start();
    driver.register("out");
    driver.register("new", "linking");
    child.say({ type: "status", number: "out", state: "logged_out" });
    child.end();
    expect(driver.status("out")).toEqual({ state: "signed_out" });
    expect(driver.status("new")).toEqual({ state: "linking" });
  });

  it("restarts after a start that fails", () => {
    const spawn = vi.fn(() => {
      throw new Error("no such file");
    });
    const { driver, problems } = setup({ spawn });
    driver.start();
    expect(problems).toEqual(["spawn_failed"]);
    vi.advanceTimersByTime(1000);
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it("does not run twice when start is called twice", () => {
    const { driver, spawn } = setup();
    driver.start();
    driver.start();
    expect(spawn).toHaveBeenCalledTimes(1);
  });
});

describe("how the child starts (AC-26)", () => {
  it("starts the exact file with no argument, no shell, private pipes and a minimal environment", () => {
    const secrets = { GH_TOKEN: "x", OPENAI_API_KEY: "x", PORT: "8799", HTTP_PROXY: "http://x", HOME: "/home/x", PATH: "/usr/bin", TMPDIR: "/tmp/x" };
    const { spawn } = start({ baseEnv: secrets });
    expect(spawn).toHaveBeenCalledWith("/opt/seira/tools/whatsapp/1/seira-wa", [], {
      shell: false,
      stdio: ["pipe", "pipe", "ignore"],
      env: { SEIRA_WA_DATA_DIR: "/data/wa", TMPDIR: "/tmp/x" },
      cwd: "/data/wa",
      windowsHide: true,
    });
  });

  it("keeps only the data folder and system variables in the environment", () => {
    expect(minimalChildEnv("/d", { PATH: "/bin", SystemRoot: "C:\\Windows", SECRET: "x", TEMP: "t" })).toEqual({
      SEIRA_WA_DATA_DIR: "/d",
      SystemRoot: "C:\\Windows",
      TEMP: "t",
    });
  });

  it("refuses a path that is not absolute", () => {
    expect(() => createWhatsAppSupervisor({ executable: "seira-wa", dataDir: "/d" })).toThrow();
  });
});

describe("protocol checks", () => {
  it("stops a child that sends a frame before hello", () => {
    const { driver, children, problems } = setup();
    driver.start();
    children[0]!.say({ type: "status", number: "n1", state: "connected" });
    expect(problems).toEqual(["before_hello"]);
    expect(children[0]!.signals).toEqual(["SIGTERM"]);
  });

  it("stops a child that never says hello", () => {
    const { driver, children, problems } = setup({ helloTimeoutMs: 5000 });
    driver.start();
    vi.advanceTimersByTime(4999);
    expect(problems).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(problems).toEqual(["no_hello"]);
    expect(children[0]!.signals).toEqual(["SIGTERM"]);
  });

  it("stops a child that breaks the contract, and reports only a code", () => {
    const cases: [unknown, string][] = [
      ["not json", "invalid_json"],
      [{ type: "status", number: "n1", state: "connected", extra: true }, "invalid_fields"],
      [{ type: "hello", version: 1 }, "second_hello"],
    ];
    for (const [frame, code] of cases) {
      const { child, problems } = start();
      child.say(frame);
      expect(problems).toEqual([code]);
      expect(child.signals).toEqual(["SIGTERM"]);
      expect(problems.every((problem) => /^[a-z_]+$/.test(problem))).toBe(true);
    }
  });

  it("stops a child that sends a line over the frame limit, and a line that is not UTF-8", () => {
    const big = start();
    big.child.stdout.emit("data", Buffer.alloc(WA_MAX_FRAME_BYTES + 1, 0x20));
    expect(big.problems).toEqual(["too_large"]);

    const bad = start();
    bad.child.stdout.emit("data", Buffer.from([0x7b, 0xff, 0x7d, 0x0a]));
    expect(bad.problems).toEqual(["invalid_utf8"]);
  });

  it("kills a child that ignores the stop signal", () => {
    const { child } = start({ stopGraceMs: 2000 });
    child.say("bad");
    expect(child.signals).toEqual(["SIGTERM"]);
    vi.advanceTimersByTime(2000);
    expect(child.signals).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("ignores frames that a stopped child sends later", () => {
    const { driver, child } = start();
    connect(driver, child);
    child.say("bad");
    child.say({ type: "status", number: "n1", state: "logged_out" });
    expect(driver.status("n1")).toEqual({ state: "connected" });
  });

  it("drops frames of a run that has ended", () => {
    const { driver, children, child } = start();
    connect(driver, child);
    child.end();
    vi.advanceTimersByTime(1000);
    children[1]!.say({ type: "hello", version: 1 });
    child.say({ type: "status", number: "n1", state: "connected" });
    expect(driver.status("n1")).toEqual({ state: "reconnecting" });
  });
});

describe("requests", () => {
  it("sends a command with a new id and ends it with the child's result", async () => {
    const { driver, child } = start();
    connect(driver, child);
    const result = driver.request({ type: "send", number: "n1", chat, text: "hello" });
    const [frame] = child.frames();
    expect(frame).toMatchObject({ type: "send", number: "n1", chat, text: "hello" });
    expect(String(frame!.id)).toMatch(/^[A-Za-z0-9_-]{16}$/);
    child.say({ type: "result", id: frame!.id, number: "n1", ok: true, message: "MSG9" });
    await expect(result).resolves.toEqual({ ok: true, message: "MSG9" });
  });

  it("passes on the error of the child", async () => {
    const { driver, child } = start();
    connect(driver, child);
    const result = driver.request({ type: "send", number: "n1", chat, text: "hello" });
    child.say({ type: "result", id: child.frames()[0]!.id, number: "n1", ok: false, error: "rate_limited" });
    await expect(result).resolves.toEqual({ ok: false, error: "rate_limited", uncertain: false });
  });

  it("ignores a result with an id that nobody waits for, and stops a child that answers for another number", async () => {
    const { driver, child, problems } = start();
    connect(driver, child);
    driver.register("n2");
    child.say({ type: "status", number: "n2", state: "connected" });
    const result = driver.request({ type: "send", number: "n1", chat, text: "hello" });
    child.say({ type: "result", id: "unknown-id", number: "n1", ok: true });
    expect(problems).toEqual([]);
    child.say({ type: "result", id: child.frames()[0]!.id, number: "n2", ok: true });
    expect(problems).toEqual(["number_mismatch"]);
    child.end();
    await expect(result).resolves.toEqual({ ok: false, error: "child_exited", uncertain: true });
  });

  it("signs out a number that was unregistered, and still drops everything else of it", async () => {
    const { driver, child, problems } = start();
    connect(driver, child);
    driver.unregister("n1");
    const events: WhatsAppDriverEvent[] = [];
    const states: unknown[] = [];
    driver.onEvent((event) => events.push(event));
    driver.onStatus((...change) => states.push(change));

    const logout = driver.request({ type: "logout", number: "n1" });
    child.say({ type: "msg", number: "n1", eid: "e1", source: "live", message });
    child.say({ type: "status", number: "n1", state: "logged_out" });
    const { id } = child.frames().at(-1)!;
    child.say({ type: "result", id, number: "n1", ok: true });
    await expect(logout).resolves.toEqual({ ok: true });
    for (const command of [{ type: "link_qr" }, { type: "send", chat, text: "x" }, { type: "history_request", chat, count: 1 }] as const) {
      await expect(driver.request({ ...command, number: "n1" } as Parameters<typeof driver.request>[0])).resolves.toMatchObject({ error: "unknown_number" });
    }
    expect(events).toEqual([]);
    expect(states).toEqual([]);
    expect(driver.statuses().size).toBe(0);
    expect(problems).toEqual([]);
  });

  it("refuses a request that cannot run now", async () => {
    const { driver, child } = start();
    driver.register("n1");
    driver.register("new", "linking");
    await expect(driver.request({ type: "send", number: "n1", chat, text: "x" })).resolves.toMatchObject({ error: "not_connected" });
    await expect(driver.request({ type: "send", number: "nope", chat, text: "x" })).resolves.toMatchObject({ error: "unknown_number" });
    child.say({ type: "status", number: "n1", state: "connected" });
    await expect(driver.request({ type: "link_qr", number: "n1" })).resolves.toMatchObject({ error: "not_allowed" });
    await expect(driver.request({ type: "send", number: "n1", chat: "bad chat", text: "x" })).resolves.toMatchObject({ error: "invalid", uncertain: false });
    expect(child.written).toEqual([]);
  });

  it("waits longer for a download, and sends one only for a connected number", async () => {
    const { driver, child } = start({ requestTimeoutMs: 30_000 });
    const download = { type: "download", number: "n1", ref: "ab12", path: "/data/wa/media/a.part" } as const;
    driver.register("n1");
    await expect(driver.request(download)).resolves.toMatchObject({ error: "not_connected" });
    connect(driver, child);
    const refused = driver.request(download);
    expect(child.frames()).toMatchObject([download]);
    child.say({ type: "result", id: child.frames()[0]!.id, number: "n1", ok: false, error: "too_large" });
    await expect(refused).resolves.toEqual({ ok: false, error: "too_large", uncertain: false });

    let result: unknown;
    void driver.request(download).then((value) => (result = value));
    await vi.advanceTimersByTimeAsync(119_999);
    expect(result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(result).toMatchObject({ ok: false, error: "timeout" });
  });

  it("refuses a request while no child is ready, and after stop", async () => {
    const { driver, children } = setup();
    driver.register("n1");
    await expect(driver.request({ type: "logout", number: "n1" })).resolves.toMatchObject({ error: "shutting_down" });
    driver.start();
    await expect(driver.request({ type: "logout", number: "n1" })).resolves.toMatchObject({ error: "unavailable" });
    expect(children[0]!.written).toEqual([]);
  });

  it("allows one pairing at a time for a number, and a new pairing after the first ends", async () => {
    const { driver, child } = start();
    driver.register("new", "linking");
    const first = driver.request({ type: "link_qr", number: "new" });
    await expect(driver.request({ type: "link_code", number: "new", phone: "15550100" })).resolves.toMatchObject({ error: "busy" });
    child.say({ type: "result", id: child.frames()[0]!.id, number: "new", ok: false, error: "failed" });
    await expect(first).resolves.toMatchObject({ ok: false });
    void driver.request({ type: "link_code", number: "new", phone: "15550100" });
    expect(child.frames()).toHaveLength(2);
  });

  it("limits the requests that wait for an answer", async () => {
    const { driver, child } = start();
    connect(driver, child);
    for (let i = 0; i < WA_MAX_PENDING_REQUESTS; i++) void driver.request({ type: "typing", number: "n1", chat, state: "composing" });
    await expect(driver.request({ type: "typing", number: "n1", chat, state: "composing" })).resolves.toMatchObject({ error: "busy" });
  });

  it("refuses a request when too many bytes wait in the pipe", async () => {
    const { driver, child } = start();
    connect(driver, child);
    child.stdin.writableLength = 5 << 20;
    await expect(driver.request({ type: "send", number: "n1", chat, text: "x" })).resolves.toMatchObject({ error: "busy" });
    expect(child.written).toEqual([]);
  });

  it("ends a request with an unknown result on timeout and never sends it again", async () => {
    const { driver, children, child } = start({ requestTimeoutMs: 1000 });
    connect(driver, child);
    const result = driver.request({ type: "send", number: "n1", chat, text: "hello" });
    vi.advanceTimersByTime(1000);
    await expect(result).resolves.toEqual({ ok: false, error: "timeout", uncertain: true });
    child.end();
    vi.advanceTimersByTime(1000);
    expect(children[1]!.written).toEqual([]);
    expect(child.written).toHaveLength(1);
  });

  it("waits for a link longer than the child can need for it", async () => {
    const { driver } = start();
    driver.register("new", "linking");
    const ended = vi.fn();
    const link = driver.request({ type: "link_qr", number: "new" });
    void link.then(ended);
    await vi.advanceTimersByTimeAsync(410_000);
    expect(ended).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(link).resolves.toMatchObject({ ok: false, error: "timeout" });
  });

  it("ends every waiting request when the child exits, and does not send them to the next child", async () => {
    const { driver, children, child } = start();
    connect(driver, child);
    const first = driver.request({ type: "send", number: "n1", chat, text: "a" });
    const second = driver.request({ type: "revoke", number: "n1", chat, message: "MSG1" });
    child.end();
    await expect(first).resolves.toEqual({ ok: false, error: "child_exited", uncertain: true });
    await expect(second).resolves.toEqual({ ok: false, error: "child_exited", uncertain: true });
    vi.advanceTimersByTime(1000);
    children[1]!.say({ type: "hello", version: 1 });
    expect(children[1]!.written).toEqual([]);
  });

  it("gives pairing material only to the request that asked for it", () => {
    const { driver, child, problems } = start();
    const events: WhatsAppDriverEvent[] = [];
    driver.onEvent((event) => events.push(event));
    driver.register("new", "linking");
    driver.register("other", "linking");
    child.say({ type: "qr", id: "unknown-id", number: "new", code: "qr", expires_in: 20 });
    expect(events).toEqual([]);
    void driver.request({ type: "link_qr", number: "new" });
    const id = String(child.frames()[0]!.id);
    child.say({ type: "qr", id, number: "new", code: "qr", expires_in: 20 });
    expect(events).toHaveLength(1);
    child.say({ type: "pair_code", id, number: "new", code: "ABCD-1234", expires_in: 20 });
    expect(problems).toEqual(["pairing_mismatch"]);
    expect(events).toHaveLength(1);
  });
});

describe("numbers", () => {
  it("maps status events to number status (AC-24)", () => {
    const { driver, child } = start();
    const seen: unknown[] = [];
    driver.onStatus((id, status) => seen.push([id, status]));
    driver.register("n1");
    child.say({ type: "status", number: "n1", state: "connected", phone_offline_days: 11 });
    expect(driver.status("n1")).toEqual({ state: "connected", phoneOfflineDays: 11, unlinkInDays: 3 });
    expect(seen.at(-1)).toEqual(["n1", { state: "connected", phoneOfflineDays: 11, unlinkInDays: 3 }]);
  });

  it("shows a number as signed out after its logout, and after a link that ended without a phone", async () => {
    const { driver, child } = start();
    connect(driver, child);
    const answer = async (command: Parameters<WhatsAppDriver["request"]>[0], result: object) => {
      const done = driver.request(command);
      child.say({ type: "result", id: child.frames().at(-1)!.id, number: command.number, ...result });
      await done;
    };
    await answer({ type: "logout", number: "n1" }, { ok: false, error: "failed" });
    expect(driver.status("n1")).toEqual({ state: "connected" });
    await answer({ type: "logout", number: "n1" }, { ok: true });
    expect(driver.status("n1")).toEqual({ state: "signed_out" });

    const link = driver.request({ type: "link_qr", number: "n1" });
    child.say({ type: "status", number: "n1", state: "pairing" });
    expect(driver.status("n1")).toEqual({ state: "linking" });
    child.say({ type: "result", id: child.frames().at(-1)!.id, number: "n1", ok: false, error: "failed" });
    await link;
    expect(driver.status("n1")).toEqual({ state: "signed_out" });
  });

  it("does not show a number that is being linked as signed out", async () => {
    const { driver, child } = start();
    driver.register("new", "linking");
    void driver.request({ type: "link_qr", number: "new" });
    child.say({ type: "status", number: "new", state: "logged_out" });
    expect(driver.status("new")).toEqual({ state: "linking" });
    child.say({ type: "result", id: child.frames().at(-1)!.id, number: "new", ok: true });
    child.say({ type: "status", number: "new", state: "logged_out" });
    expect(driver.status("new")).toEqual({ state: "signed_out" });
  });

  it("drops the events of a number that was removed and ends its requests", async () => {
    const { driver, child } = start();
    connect(driver, child);
    const events: WhatsAppDriverEvent[] = [];
    driver.onEvent((event) => events.push(event));
    const result = driver.request({ type: "send", number: "n1", chat, text: "x" });
    driver.unregister("n1");
    await expect(result).resolves.toEqual({ ok: false, error: "removed", uncertain: true });
    child.say({ type: "msg", number: "n1", eid: "e1", source: "live", message });
    child.say({ type: "status", number: "n1", state: "connected" });
    expect(events).toEqual([]);
    expect(driver.status("n1")).toBeUndefined();
    await expect(driver.request({ type: "send", number: "n1", chat, text: "x" })).resolves.toMatchObject({ error: "unknown_number" });
  });

  it("shows updating for linked numbers while an update runs", () => {
    const { driver, child } = start();
    connect(driver, child);
    driver.register("out");
    child.say({ type: "status", number: "out", state: "logged_out" });
    driver.setUpdating(true);
    expect(driver.status("n1")).toEqual({ state: "updating" });
    expect(driver.status("out")).toEqual({ state: "signed_out" });
    driver.setUpdating(false);
    expect(driver.status("n1")).toEqual({ state: "connected" });
  });

  it("keeps the warning about a phone that is offline when the connection drops, also under the mark", () => {
    const { driver, child } = start();
    connect(driver, child);
    child.say({ type: "status", number: "n1", state: "disconnected", phone_offline_days: 12 });
    const offline = driver.status("n1");
    expect(offline).toMatchObject({ state: "reconnecting", phoneOfflineDays: 12 });
    child.say({ type: "status", number: "n1", state: "connected" });
    driver.setUpdating(true);
    child.say({ type: "status", number: "n1", state: "disconnected", phone_offline_days: 12 });
    expect(driver.status("n1")).toEqual({ state: "updating" });
    driver.setUpdating(false);
    expect(driver.status("n1")).toEqual(offline);
  });

  it("does not bring back a number that is removed when it shows the update", () => {
    const { driver, child } = start();
    connect(driver, child);
    driver.onStatus((id, status) => { if (status?.state === "updating") driver.unregister(id); });
    driver.setUpdating(true);
    driver.setUpdating(false);
    expect(driver.status("n1")).toBeUndefined();
  });

  it("keeps the real status under the mark: a connected number can send, and a number that went down shows it later", async () => {
    const { driver, child } = start();
    connect(driver, child);
    driver.register("held");
    child.say({ type: "status", number: "held", state: "paused", until: 1_700_000_000_000 });
    const held = driver.status("held");
    expect(held?.state).toBe("paused");
    driver.setUpdating(true);
    driver.setUpdating(true);
    expect(driver.status("held")).toEqual({ state: "updating" });
    void driver.request({ type: "send", number: "n1", chat, text: "x" });
    expect(child.frames().at(-1)).toMatchObject({ type: "send", number: "n1" });
    child.end();
    await expect(driver.request({ type: "send", number: "n1", chat, text: "x" })).resolves.toMatchObject({ ok: false });
    driver.setUpdating(false);
    expect(driver.status("n1")).toEqual({ state: "reconnecting" });
    expect(driver.status("held")).toEqual(held);
  });

  it("keeps showing updating until the number is connected, and leaves a number that is still linking", () => {
    const { driver, child } = start();
    connect(driver, child);
    driver.register("new", "linking");
    driver.setUpdating(true);
    expect(driver.status("new")).toEqual({ state: "linking" });
    child.say({ type: "status", number: "n1", state: "disconnected" });
    child.say({ type: "status", number: "n1", state: "connecting" });
    expect(driver.status("n1")).toEqual({ state: "updating" });
    child.say({ type: "status", number: "n1", state: "connected" });
    expect(driver.status("n1")).toEqual({ state: "connected" });
    child.say({ type: "status", number: "n1", state: "connecting" });
    expect(driver.status("n1")).toEqual({ state: "reconnecting" });
  });
});

describe("a program that is looked up before each start", () => {
  it("asks again for every run", () => {
    const files = ["/tools/1/seira-wa", "/tools/2/seira-wa"];
    const { spawn, child } = start({ executable: () => files.shift() ?? null });
    child.end();
    vi.advanceTimersByTime(1_000);
    expect(spawn.mock.calls.map((call) => (call as unknown[])[0])).toEqual(["/tools/1/seira-wa", "/tools/2/seira-wa"]);
  });

  it("starts nothing when there is no verified program, and looks again later", () => {
    let file: string | null = null;
    const { driver, spawn, problems } = setup({ executable: () => file });
    driver.start();
    expect(spawn).not.toHaveBeenCalled();
    expect(problems).toEqual(["spawn_failed"]);
    file = "/tools/1/seira-wa";
    vi.advanceTimersByTime(1_000);
    expect(spawn).toHaveBeenCalledTimes(1);
  });
});

describe("events that need a stored answer", () => {
  it("answers an event once, by its token, and only while the same child runs", () => {
    const { driver, children, child } = start();
    connect(driver, child);
    const seen = tokens(driver);
    child.say({ type: "msg", number: "n1", eid: "e1", source: "live", message });
    expect(seen).toHaveLength(1);
    expect(driver.acknowledge(seen[0]!, "stored")).toBe("sent");
    expect(child.frames().at(-1)).toEqual({ type: "stored", number: "n1", event: "e1", outcome: "stored" });
    expect(driver.acknowledge(seen[0]!, "stored")).toBe("refused");
    expect(driver.acknowledge("e1" as WhatsAppEventToken, "stored")).toBe("refused");
    expect(driver.acknowledge("never-sent" as WhatsAppEventToken, "stored")).toBe("refused");

    child.say({ type: "msg", number: "n1", eid: "e2", source: "live", message });
    child.end();
    vi.advanceTimersByTime(1000);
    children[1]!.say({ type: "hello", version: 1 });
    expect(driver.acknowledge(seen[1]!, "stored")).toBe("refused");
    expect(children[1]!.written).toEqual([]);
  });

  it("refuses a late answer after a restart, even when the new child uses the same event id", () => {
    const { driver, children, child } = start();
    connect(driver, child);
    const seen = tokens(driver);
    child.say({ type: "msg", number: "n1", eid: "e1", source: "live", message });
    const late = seen[0]!;
    // Storage is slow: the child ends and its replacement sends the same event again.
    child.end();
    vi.advanceTimersByTime(1000);
    const second = children[1]!;
    second.say({ type: "hello", version: 1 });
    second.say({ type: "status", number: "n1", state: "connected" });
    second.say({ type: "msg", number: "n1", eid: "e1", source: "live", message });
    expect(seen).toHaveLength(2);
    expect(seen[1]).not.toBe(late);
    // The storage of the first event completes now. It must not answer the event of the new child.
    expect(driver.acknowledge(late, "stored")).toBe("refused");
    expect(second.written).toEqual([]);
    expect(driver.acknowledge(seen[1]!, "stored")).toBe("sent");
    expect(second.frames()).toEqual([{ type: "stored", number: "n1", event: "e1", outcome: "stored" }]);
  });

  it("refuses an answer for a number that was removed and added again", () => {
    const { driver, child } = start();
    connect(driver, child);
    const seen = tokens(driver);
    child.say({ type: "msg", number: "n1", eid: "e1", source: "live", message });
    driver.unregister("n1");
    driver.register("n1");
    child.say({ type: "status", number: "n1", state: "connected" });
    expect(driver.acknowledge(seen[0]!, "stored")).toBe("refused");
    expect(child.written).toEqual([]);
    child.say({ type: "msg", number: "n1", eid: "e1", source: "live", message });
    expect(driver.acknowledge(seen[1]!, "stored")).toBe("sent");
  });

  it("carries a discard and a failure to the child", () => {
    const { driver, child } = start();
    connect(driver, child);
    const seen = tokens(driver);
    child.say({ type: "msg", number: "n1", eid: "e1", source: "live", message });
    child.say({ type: "call", number: "n1", eid: "e2", chat, id: "CALL1", at: 1, video: false, event: "missed" });
    expect(driver.acknowledge(seen[0]!, "discarded")).toBe("sent");
    expect(driver.acknowledge(seen[1]!, "failed")).toBe("sent");
    expect(child.frames().map((frame) => frame.outcome)).toEqual(["discarded", "failed"]);
  });

  it("waits for an answer to a reaction and to a poll vote", () => {
    const { driver, child } = start();
    connect(driver, child);
    const seen = tokens(driver);
    child.say({ type: "reaction", number: "n1", eid: "e1", chat, message: "MSG1", sender: chat, emoji: null, at: 1 });
    child.say({ type: "poll_vote", number: "n1", eid: "e2", chat, poll: "MSG1", voter: chat, options: [], at: 1 });
    for (const token of seen) expect(driver.acknowledge(token, "stored")).toBe("sent");
    expect(child.frames().map((frame) => frame.event)).toEqual(["e1", "e2"]);
  });

  it("keeps an event that waits while the pipe is full, and answers it when the pipe has room", () => {
    const { driver, child, problems } = start();
    connect(driver, child);
    const seen = tokens(driver);
    child.say({ type: "msg", number: "n1", eid: "e1", source: "live", message });
    child.stdin.writableLength = 5 << 20;
    expect(driver.acknowledge(seen[0]!, "stored")).toBe("busy");
    expect(child.written).toEqual([]);
    child.stdin.writableLength = 0;
    expect(driver.acknowledge(seen[0]!, "stored")).toBe("sent");
    expect(child.frames()).toEqual([{ type: "stored", number: "n1", event: "e1", outcome: "stored" }]);
    expect(problems).toEqual([]);
  });

  it("keeps an event when the outcome is not valid", () => {
    const { driver, child } = start();
    connect(driver, child);
    const seen = tokens(driver);
    child.say({ type: "msg", number: "n1", eid: "e1", source: "live", message });
    expect(driver.acknowledge(seen[0]!, "bogus" as never)).toBe("refused");
    expect(driver.acknowledge(seen[0]!, "stored")).toBe("sent");
  });

  it("stops the run when the pipe is closed, and loses no answer silently", () => {
    const { driver, children, child, problems } = start();
    connect(driver, child);
    const seen = tokens(driver);
    child.say({ type: "msg", number: "n1", eid: "e1", source: "live", message });
    child.stdin.writable = false;
    expect(driver.acknowledge(seen[0]!, "stored")).toBe("failed");
    expect(problems).toEqual(["pipe_closed"]);
    expect(child.signals).toEqual(["SIGTERM"]);
    // The run is over: its token answers nothing, and the child that follows sends the event again.
    expect(driver.acknowledge(seen[0]!, "stored")).toBe("refused");
    child.end();
    vi.advanceTimersByTime(1000);
    expect(children).toHaveLength(2);
  });

  it("treats an error that the pipe reports after the write as a transport failure", async () => {
    const { driver, child, problems } = start();
    connect(driver, child);
    const seen = tokens(driver);
    child.say({ type: "msg", number: "n1", eid: "e1", source: "live", message });
    child.stdin.failNextWrite = new Error("broken pipe");
    expect(driver.acknowledge(seen[0]!, "stored")).toBe("sent");
    await Promise.resolve();
    await Promise.resolve();
    expect(problems).toEqual(["pipe_error"]);
    expect(child.signals).toEqual(["SIGTERM"]);
  });

  it("treats an error event of the pipe as a transport failure", () => {
    const { child, problems } = start();
    child.stdin.emit("error", new Error("EPIPE"));
    expect(problems).toEqual(["pipe_error"]);
    expect(child.signals).toEqual(["SIGTERM"]);
  });

  it("stops a child that reuses an event id or leaves too many events without an answer", () => {
    const repeat = start();
    connect(repeat.driver, repeat.child);
    repeat.child.say({ type: "msg", number: "n1", eid: "e1", source: "live", message });
    repeat.child.say({ type: "msg", number: "n1", eid: "e1", source: "live", message });
    expect(repeat.problems).toEqual(["duplicate_event_id"]);

    const flood = start();
    connect(flood.driver, flood.child);
    for (let i = 0; i <= WA_MAX_UNANSWERED_EVENTS; i++) flood.child.say({ type: "msg", number: "n1", eid: `e${i}`, source: "history", message });
    expect(flood.problems).toEqual(["too_many_unanswered"]);
  });

  it("does not let a failing listener break the supervisor", () => {
    const { driver, child } = start();
    connect(driver, child);
    driver.onEvent(() => {
      throw new Error("listener failed");
    });
    child.say({ type: "receipt", number: "n1", chat, ids: ["MSG1"], status: "read", at: 1 });
    child.say({ type: "status", number: "n1", state: "logged_out" });
    expect(driver.status("n1")).toEqual({ state: "signed_out" });
  });
});

describe("stop", () => {
  it("sends shutdown, closes the pipe, waits for the exit and does not restart", async () => {
    const { driver, spawn, child } = start();
    connect(driver, child);
    const pending = driver.request({ type: "send", number: "n1", chat, text: "x" });
    const stopped = vi.fn();
    const stopping = driver.stop().then(stopped);
    expect(child.frames().at(-1)).toEqual({ type: "shutdown" });
    expect(child.stdinEnded).toBe(true);
    await expect(pending).resolves.toEqual({ ok: false, error: "shutting_down", uncertain: true });
    await Promise.resolve();
    expect(stopped).not.toHaveBeenCalled();
    child.end();
    await stopping;
    expect(stopped).toHaveBeenCalled();
    expect(driver.status("n1")).toEqual({ state: "reconnecting" });
    vi.advanceTimersByTime(120_000);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it("kills a child that does not exit after shutdown", async () => {
    const { driver, child } = start({ stopGraceMs: 3000 });
    const stopping = driver.stop();
    vi.advanceTimersByTime(3000);
    expect(child.signals).toEqual(["SIGKILL"]);
    child.end();
    await stopping;
  });

  it("cancels a restart that waits, and can start again", async () => {
    const { driver, children, spawn, child } = start();
    child.end();
    await driver.stop();
    vi.advanceTimersByTime(120_000);
    expect(spawn).toHaveBeenCalledTimes(1);
    driver.start();
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(children).toHaveLength(2);
  });

  it("does not start a new child while the old one still ends, and starts it after the exit", async () => {
    const { driver, children, spawn, child } = start({ stopGraceMs: 3000 });
    connect(driver, child);
    const stopping = driver.stop();
    driver.start();
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(driver.status("n1")).toEqual({ state: "connected" });
    // A request in this time has no child to go to.
    await expect(driver.request({ type: "send", number: "n1", chat, text: "x" })).resolves.toMatchObject({ error: "unavailable" });
    vi.advanceTimersByTime(3000);
    expect(child.signals).toEqual(["SIGKILL"]);
    expect(spawn).toHaveBeenCalledTimes(1);
    child.end();
    await stopping;
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(driver.status("n1")).toEqual({ state: "reconnecting" });
    // The exit of the old child scheduled no restart of its own.
    vi.advanceTimersByTime(120_000);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(children).toHaveLength(2);
  });

  it("lets a late exit of an old child change nothing of the new run", async () => {
    const { driver, children, child } = start();
    connect(driver, child);
    const stopping = driver.stop();
    driver.start();
    child.end();
    await stopping;
    const second = children[1]!;
    second.say({ type: "hello", version: 1 });
    second.say({ type: "status", number: "n1", state: "connected" });
    const result = driver.request({ type: "send", number: "n1", chat, text: "x" });
    const id = String(second.frames()[0]!.id);
    // The old child reports its end again, and an old child cannot answer a request of the new one.
    child.end();
    child.emit("error", new Error("late"));
    expect(driver.status("n1")).toEqual({ state: "connected" });
    second.say({ type: "result", id, number: "n1", ok: true });
    await expect(result).resolves.toEqual({ ok: true });
  });

  it("keeps the run reserved when the child reports an error and the kill fails, and starts no second child", async () => {
    const { driver, spawn, children, problems, child } = start({ stopGraceMs: 1000 });
    connect(driver, child);
    child.killError = new Error("EPERM");
    const stopped = vi.fn();
    const stopping = driver.stop().then(stopped);
    // The child reports that the kill failed. This is not an exit.
    child.emit("error", new Error("EPERM"));
    driver.start();
    vi.advanceTimersByTime(10_000);
    await Promise.resolve();
    expect(stopped).not.toHaveBeenCalled();
    expect(spawn).toHaveBeenCalledTimes(1);
    // The supervisor keeps trying to kill it.
    expect(child.signals.filter((signal) => signal === "SIGKILL").length).toBeGreaterThanOrEqual(5);
    expect(driver.status("n1")).toEqual({ state: "connected" });
    expect(problems).toEqual([]);
    // Only the confirmed end frees the run, and then the waiting start goes on.
    child.killError = undefined;
    child.end();
    await stopping;
    expect(stopped).toHaveBeenCalled();
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(children).toHaveLength(2);
  });

  it("stops and keeps a running child that reports an error, and restarts only after its exit", () => {
    const { driver, spawn, problems, child } = start({ stopGraceMs: 1000 });
    connect(driver, child);
    child.emit("error", new Error("signal failed"));
    expect(problems).toEqual(["child_error"]);
    expect(child.signals).toEqual(["SIGTERM"]);
    vi.advanceTimersByTime(120_000);
    // The child still runs: no restart, and no second child on the same session data.
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(child.signals.at(-1)).toBe("SIGKILL");
    child.end();
    expect(driver.status("n1")).toEqual({ state: "reconnecting" });
    vi.advanceTimersByTime(1000);
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it("frees the run when a child never started, and restarts after the backoff", () => {
    const { driver, spawn, children, problems } = setup();
    driver.start();
    const child = children[0]!;
    child.pid = undefined;
    child.emit("error", new Error("ENOENT"));
    expect(problems).toEqual(["spawn_failed"]);
    // The `close` that may follow changes nothing more.
    child.end();
    expect(spawn).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1000);
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it("starts only once when stop and start come in turns, and not at all when stop comes last", async () => {
    const { driver, spawn, child } = start();
    const first = driver.stop();
    driver.start();
    const second = driver.stop();
    driver.start();
    const third = driver.stop();
    expect(spawn).toHaveBeenCalledTimes(1);
    child.end();
    await Promise.all([first, second, third]);
    vi.advanceTimersByTime(120_000);
    expect(spawn).toHaveBeenCalledTimes(1);

    const again = start();
    const stopping = again.driver.stop();
    again.driver.start();
    again.driver.stop();
    again.driver.start();
    again.child.end();
    await stopping;
    expect(again.spawn).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(120_000);
    expect(again.spawn).toHaveBeenCalledTimes(2);
  });
});
