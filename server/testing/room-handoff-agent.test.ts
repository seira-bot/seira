import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { selfThreadOpening } from "../host/self-threads.ts";
import { removeTempDir } from "./cleanup.ts";
import { ownTurnText, readJsonDuringRewrite, runRoomHandoffAgent } from "./room-handoff-agent.ts";
import { readJsonLines } from "./json-lines.ts";

async function withMcp(script: string, test: (run: () => Promise<string>, dir: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "seira-handoff-process-"));
  const config = join(dir, "mcp.json");
  const prompt = join(dir, "system.txt");
  const plan = join(dir, "plan.json");
  writeFileSync(config, JSON.stringify({ mcpServers: { agents: {
    command: process.execPath, args: ["-e", script], env: { SEIRA_BOT_ID: "fixture", FIXTURE_HOME: dir },
  } } }));
  writeFileSync(prompt, "Only this disposable test fixture.");
  writeFileSync(plan, JSON.stringify({ fixture: { reply: "Completed fixture" } }));
  try { await test(() => runRoomHandoffAgent(["--mcp-config", config, "--append-system-prompt-file", prompt], plan), dir); }
  finally { await removeTempDir(dir); }
}

it("rejects malformed MCP output rather than crashing the provider process", () => withMcp(
  'process.stdout.write("not json\\n"); setInterval(() => {}, 1000);',
  async run => { await expect(run()).rejects.toThrow("Fixture MCP returned malformed JSON"); },
));

it("rejects an unexpected MCP exit without waiting for a pending call to time out", () => withMcp(
  'process.stdin.once("data", () => process.exit(7));',
  async run => { await expect(run()).rejects.toThrow("Fixture MCP exited unexpectedly: 7"); },
));

it("reaps the MCP process even if it ignores graceful shutdown", () => withMcp(`
  require("node:fs").writeFileSync(require("node:path").join(process.env.FIXTURE_HOME, "pid"), String(process.pid));
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 1000);
  require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
    const request = JSON.parse(line);
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: {} }) + "\\n");
  });
`, async (run, dir) => {
  await expect(run()).resolves.toBe("Completed fixture");
  const pid = Number(readFileSync(join(dir, "pid"), "utf8"));
  expect(() => process.kill(pid, 0)).toThrow();
}));

// Answers every request, as an agents server that has nothing to say does.
const RESPONDER = `require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const request = JSON.parse(line);
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: {} }) + "\\n");
});`;

it("reads a turn's own words: a replayed history and recalled passages are not the turn's", () => {
  const replayed = "[This conversation received an update outside your provider session. The complete current history follows so you can use that update in your next response:]\n\nUser: OTHER-JOB\n\n[Now reply to the user's latest message:]\n\nTHIS-JOB";
  expect(ownTurnText({ message: { content: replayed } })).toBe("\n\nTHIS-JOB");
  const recalled = "Recalled for this message — passages from your own memory files and earlier conversations: OTHER-JOB\n[end of recalled passages — the message follows]\nTHIS-JOB";
  expect(ownTurnText({ message: { content: [{ type: "text", text: recalled }] } })).toBe("\nTHIS-JOB");
});

it("leaves out the note a self-opened thread starts with, which names its parent thread", () => {
  expect(ownTurnText({ message: { content: selfThreadOpening("ASSIGN-JOB: [open] a job", "HOLD-JOB") } })).toBe("\n\nHOLD-JOB");
  expect(ownTurnText({ message: { content: selfThreadOpening("", "HOLD-JOB") } })).toBe("\n\nHOLD-JOB");
});

it("runs the script entry a turn was itself asked for, a one-shot entry once, and refuses a turn nobody scripted", () => withMcp(RESPONDER, async (_run, dir) => {
  const plan = join(dir, "plan.json");
  writeFileSync(plan, JSON.stringify({ fixture: { script: [
    { key: "loop", repeat: true, match: ["LOOP"], reply: "looped" },
    { key: "job", match: ["JOB"], reply: "job done" },
  ] } }));
  const turn = (text: string) => runRoomHandoffAgent(["--mcp-config", join(dir, "mcp.json"), "--append-system-prompt-file", join(dir, "system.txt")], plan, { message: { content: text } });
  await expect(turn("User: JOB\n\n[Now reply to the user's latest message:]\n\nLOOP")).resolves.toBe("looped");
  await expect(turn("JOB: build it")).resolves.toBe("job done");
  await expect(turn("JOB: build it")).rejects.toThrow("Unplanned fixture turn for fixture: JOB: build it");
  await expect(turn("LOOP")).resolves.toBe("looped");
  const evidence = readJsonLines(`${plan}.evidence.jsonl`);
  expect(evidence.map((record) => record.planKey ?? (record.unplanned ? "unplanned" : null))).toEqual(["loop", "job", "unplanned", "loop"]);
}));

async function within<T>(work: Promise<T> | (() => boolean), what: string, ms = 5_000): Promise<T | void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`Timed out: ${what}`)), ms); });
  const done = typeof work === "function"
    ? (async () => { while (!work()) await new Promise(resolve => setTimeout(resolve, 10)); })()
    : work;
  try { return await Promise.race([done, late]); } finally { clearTimeout(timer); }
}

// Holds the first turn open on its gate until the second turn, which has no gate, has run to its end, as two threads of
// one bot do. A second turn that picks the first turn's gated plan never ends, and the test fails on the time limit.
async function overlap(plan: string, dir: string, text: string): Promise<[string, string]> {
  const argv = ["--mcp-config", join(dir, "mcp.json"), "--append-system-prompt-file", join(dir, "system.txt")];
  const turn = () => runRoomHandoffAgent(argv, plan, { message: { content: text } });
  let firstEnded = false;
  const first = turn().finally(() => { firstEnded = true; });
  let second: Promise<string> | undefined;
  try {
    await within(() => existsSync(join(dir, "ready")) || firstEnded, "the first turn holds its gate");
    expect(firstEnded).toBe(false);
    second = turn();
    const secondReply = await within(second, "the second turn ends while the first one holds its gate") as string;
    expect(firstEnded).toBe(false);
    writeFileSync(join(dir, "gate"), "open");
    return [await first, secondReply];
  } finally {
    writeFileSync(join(dir, "gate"), "open");
    await Promise.allSettled(second ? [first, second] : [first]);
  }
}

it("gives a one-shot script entry to the first of two overlapping turns of one bot", () => withMcp(RESPONDER, async (_run, dir) => {
  const plan = join(dir, "plan.json");
  writeFileSync(plan, JSON.stringify({ fixture: { script: [
    { key: "first", match: ["JOB"], reply: "first done", readyFile: join(dir, "ready"), gateFile: join(dir, "gate") },
    { key: "second", match: ["JOB"], reply: "second done" },
  ] } }));
  await expect(overlap(plan, dir, "JOB: build it")).resolves.toEqual(["first done", "second done"]);
  const evidence = readJsonLines(`${plan}.evidence.jsonl`);
  expect(evidence.map((record) => record.planKey).sort()).toEqual(["first", "second"]);
}));

it("gives each of two overlapping turns of one bot its own place in a turn list", () => withMcp(RESPONDER, async (_run, dir) => {
  const plan = join(dir, "plan.json");
  writeFileSync(plan, JSON.stringify({ fixture: { turns: [
    { reply: "turn one", readyFile: join(dir, "ready"), gateFile: join(dir, "gate") },
    { reply: "turn two" },
  ] } }));
  await expect(overlap(plan, dir, "anything")).resolves.toEqual(["turn one", "turn two"]);
  expect(readJsonLines(`${plan}.evidence.jsonl`).map((record) => record.turnIndex).sort()).toEqual([0, 1]);
}));

it("reclaims the reservation of a turn that was killed, and keeps the one of a turn that finished", () => withMcp(RESPONDER, async (_run, dir) => {
  const plan = join(dir, "plan.json");
  writeFileSync(plan, JSON.stringify({ fixture: { script: [
    { key: "killed", match: ["KILLED"], reply: "killed entry" },
    { key: "done", match: ["DONE"], reply: "done entry" },
  ] } }));
  const deadPid = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }).stdout;
  const reserved = `${plan}.reserved`;
  mkdirSync(reserved);
  for (const name of ["turn-0", "entry-killed", "entry-done"]) writeFileSync(join(reserved, `fixture.${name}`), deadPid);
  writeFileSync(`${plan}.evidence.jsonl`, JSON.stringify({ botId: "fixture", turnIndex: 0, planKey: "done" }) + "\n");
  const turn = (text: string) => runRoomHandoffAgent(["--mcp-config", join(dir, "mcp.json"), "--append-system-prompt-file", join(dir, "system.txt")], plan, { message: { content: text } });
  await expect(turn("KILLED")).resolves.toBe("killed entry");
  await expect(turn("DONE")).rejects.toThrow("Unplanned fixture turn for fixture: DONE");
  expect(readJsonLines(`${plan}.evidence.jsonl`).map((record) => record.turnIndex)).toEqual([0, 1, 2]);
}));

it("starts a turn on the rewritten plan when the turn reads it during the rewrite", () => withMcp(RESPONDER, async (run, dir) => {
  const plan = join(dir, "plan.json");
  writeFileSync(plan, "");
  setTimeout(() => writeFileSync(plan, JSON.stringify({ fixture: { reply: "Rewritten plan" } })), 50);
  await expect(run()).resolves.toBe("Rewritten plan");
}));

it("still fails on a plan that stays malformed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "seira-handoff-plan-"));
  try {
    writeFileSync(join(dir, "plan.json"), "{");
    await expect(readJsonDuringRewrite(join(dir, "plan.json"), 100)).rejects.toThrow(SyntaxError);
  } finally { await removeTempDir(dir); }
});
