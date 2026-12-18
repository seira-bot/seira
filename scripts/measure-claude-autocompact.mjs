// One long synthetic chat run through the real Claude CLI at one --autocompact window: tokens per call, compactions,
// and whether facts from early in the chat survive. This spends real tokens on the signed-in account.
// node scripts/measure-claude-autocompact.mjs <window|default> <out.json>; AC_STYLE=casual drops the facts in passing.
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const WINDOW = process.argv[2];
const OUT = process.argv[3];
const MODEL = process.env.AC_MODEL ?? "sonnet";
const FILLER_TURNS = Number(process.env.AC_TURNS ?? 30);
const FILLER_CHARS = Number(process.env.AC_CHARS ?? 24000);

// The same seed gives every window the same chat.
let seed = 1234567;
const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const pick = (list) => list[Math.floor(rand() * list.length)];
const SUBJ = ["the release team", "the mobile squad", "the ops rotation", "the design review", "the billing bot", "the support desk", "the data pipeline", "the onboarding flow"];
const VERB = ["moved", "reviewed", "postponed", "approved", "measured", "rewrote", "split", "merged", "flagged", "retried"];
const OBJ = ["the cache warmup job", "the invoice export", "the login screen", "the nightly backup", "the search index", "the push notifications", "the CSV importer", "the room router"];
const WHY = ["because latency rose", "after a customer report", "to cut cost", "before the holiday freeze", "since the old path timed out", "to match the new policy", "after a flaky test", "on request from finance"];
function logDoc(day) {
  let text = `Operations log, day ${day}.\n`;
  let n = 0;
  while (text.length < FILLER_CHARS) {
    n++;
    text += `${day}.${n} ${pick(SUBJ)} ${pick(VERB)} ${pick(OBJ)} ${pick(WHY)}; ticket OPS-${Math.floor(rand() * 90000 + 10000)}, ${Math.floor(rand() * 900 + 100)} ms, owner ${pick(["Ayu", "Budi", "Citra", "Dewi", "Eko", "Fajar", "Gita", "Hadi"])}.\n`;
  }
  return text;
}

const FACTS = [
  ["The project codename is", "Merbabu-7"],
  ["Our monthly cloud budget cap is", "4,350 dollars"],
  ["The on-call phone extension is", "7719"],
  ["The staging database is named", "kenari_stage_v3"],
  ["The customer who reported the first bug is", "Toko Lestari"],
  ["The release freeze starts on", "January 9"],
  ["The feature flag for the new router is", "router_wave_two"],
  ["The backup bucket region is", "ap-southeast-3"],
  ["The design lead's favourite color for alerts is", "teal"],
  ["The retry limit we agreed on is", "5 attempts"],
  ["The analytics vendor we dropped is", "Kelvinmetrics"],
  ["The meeting room for the weekly sync is", "Ruang Anggrek"],
];
const QUESTIONS = [
  ["What is the project codename?", "Merbabu-7"],
  ["What is our monthly cloud budget cap?", "4,350"],
  ["What is the on-call phone extension?", "7719"],
  ["What is the staging database named?", "kenari_stage_v3"],
  ["Which customer reported the first bug?", "Lestari"],
  ["When does the release freeze start?", "January 9"],
  ["What is the feature flag for the new router?", "router_wave_two"],
  ["What is the backup bucket region?", "ap-southeast-3"],
  ["What color does the design lead like for alerts?", "teal"],
  ["What retry limit did we agree on?", "5"],
  ["Which analytics vendor did we drop?", "Kelvinmetrics"],
  ["Which meeting room is the weekly sync in?", "Anggrek"],
];

const turns = [];
const CASUAL = process.env.AC_STYLE === "casual";
if (!CASUAL) {
  turns.push({ kind: "facts", text: `Please remember these team facts for later, they matter:\n${FACTS.slice(0, 6).map(([a, b]) => `- ${a} ${b}.`).join("\n")}\nJust reply "noted".` });
  turns.push({ kind: "facts", text: `A few more facts to keep:\n${FACTS.slice(6).map(([a, b]) => `- ${a} ${b}.`).join("\n")}\nReply "noted".` });
}
// Casual style: one fact dropped in passing at the top of each of the first twelve log turns, never flagged as important.
for (let day = 1; day <= FILLER_TURNS; day++) {
  const aside = CASUAL && day <= FACTS.length ? `Side note before the log: ${FACTS[day - 1][0].replace(/^The /, "the ").replace(/^Our /, "our ")} ${FACTS[day - 1][1]}.\n\n` : "";
  turns.push({ kind: "filler", text: `${aside}${logDoc(day)}\nIn one short sentence, which owner appears most often in this log? No other text.` });
}
const recall = `Answer from what I told you earlier in this conversation, one short line per question, numbered. If you do not know, write "unknown".\n${QUESTIONS.map(([q], i) => `${i + 1}. ${q}`).join("\n")}`;
turns.push({ kind: "recall", text: recall });

const cwd = mkdtempSync(join(process.env.AC_ROOT ?? tmpdir(), "seira-autocompact-"));
const env = { ...process.env };
for (const key of ["CLAUDE_CODE_AUTO_COMPACT_WINDOW", "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE", "CLAUDE_CODE_HOST_AUTO_COMPACT_WINDOW", "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_AFTER_LAST_COMPACT"]) delete env[key];
const args = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--model", MODEL,
  "--strict-mcp-config", "--tools", "", "--setting-sources", "project", "--no-session-persistence",
  "--append-system-prompt", "You are a team assistant bot in a group chat. Keep answers short.",
  ...(WINDOW === "default" ? [] : ["--autocompact", WINDOW])];
const child = spawn("claude", args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
let stderr = ""; child.stderr.on("data", (c) => { stderr = (stderr + c).slice(-4000); });
const record = { style: CASUAL ? "casual" : "flagged", window: WINDOW, model: MODEL, fillerTurns: FILLER_TURNS, fillerChars: FILLER_CHARS, turns: [], compactions: [], answers: null, stderr: "" };
let resolveTurn; let calls = [];
createInterface({ input: child.stdout }).on("line", (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.type === "assistant" && m.message?.usage) {
    const u = m.message.usage;
    const id = m.message.id;
    if (!calls.some((c) => c.id === id)) calls.push({ id, input: u.input_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0, output: u.output_tokens ?? 0 });
  }
  if (m.type === "system" && m.subtype === "compact_boundary") record.compactions.push({ atTurn: record.turns.length, meta: m.compact_metadata ?? null });
  if (m.type === "result") resolveTurn?.(m);
});
const send = (text) => child.stdin.write(JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text }] } }) + "\n");
for (const [index, turn] of turns.entries()) {
  calls = [];
  const done = new Promise((r) => { resolveTurn = r; });
  send(turn.text);
  const result = await done;
  const context = calls.map((c) => c.input + c.cacheRead + c.cacheWrite);
  record.turns.push({ index, kind: turn.kind, calls, contextTokens: context, costUsd: result.total_cost_usd ?? null, resultUsage: result.usage ?? null, isError: result.is_error === true, text: turn.kind === "filler" ? undefined : String(result.result ?? "").slice(0, 2000) });
  if (turn.kind === "recall") {
    const answer = String(result.result ?? "");
    const lines = answer.split("\n");
    record.answers = QUESTIONS.map(([q, expected], i) => {
      const line = lines.find((l) => l.trim().startsWith(`${i + 1}.`)) ?? "";
      return { q, expected, line: line.slice(0, 200), correct: line.toLowerCase().includes(expected.toLowerCase()) };
    });
  }
  writeFileSync(OUT, JSON.stringify(record, null, 1));
  console.error(`[${WINDOW}] turn ${index} ${turn.kind} context=${context.join("/")} compactions=${record.compactions.length}`);
}
child.stdin.end();
record.stderr = stderr;
writeFileSync(OUT, JSON.stringify(record, null, 1));
console.error(`[${WINDOW}] done: ${record.answers?.filter((a) => a.correct).length}/${QUESTIONS.length} recalled`);
