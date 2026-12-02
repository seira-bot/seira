// Lists Vitest tests that failed in CI and then passed when the same commit ran again.
// Usage: node scripts/testing/flaky-candidates.mjs [--days 14] [--repo owner/name] [--min-commits 2]
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { loadRetryList } from "./ci-retry-list.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const TEST_FILE = String.raw`\S+\.test\.(?:ts|tsx|mjs|cjs|js)`;
const FAIL_LINE = new RegExp(String.raw`^\s*FAIL\s+(${TEST_FILE}) > (.+?)(?:\s+\d+ms)?\s*$`);
const TIMESTAMP = /^\d{4}-\d\d-\d\dT[\d:.]+Z /;

/** @param {string} logText @returns {{ file: string, test: string }[]} */
export function failedTests(logText) {
  const seen = new Map();
  for (const raw of logText.split("\n")) {
    const match = FAIL_LINE.exec(stripVTControlCharacters(raw).replace(TIMESTAMP, "").replace(/\r$/, ""));
    if (match) seen.set(`${match[1]}\0${match[2]}`, { file: match[1], test: match[2] });
  }
  return [...seen.values()];
}

/** @param {{ file: string, test: string, run: number, attempt: number, sha: string, at: string }[]} records
 * @param {{ minCommits?: number, listed?: { file: string, test: string }[] }} [options] */
export function flakyCandidates(records, { minCommits = 2, listed = [] } = {}) {
  const groups = new Map();
  for (const record of records) {
    const key = `${record.file}\0${record.test}`;
    const group = groups.get(key) ?? { file: record.file, test: record.test, shas: new Set(), runs: new Set(), lastSeen: "" };
    group.shas.add(record.sha);
    group.runs.add(record.run);
    if (record.at > group.lastSeen) group.lastSeen = record.at;
    groups.set(key, group);
  }
  return [...groups.values()]
    .filter((group) => group.shas.size >= minCommits)
    .map((group) => ({
      file: group.file,
      test: group.test,
      commits: group.shas.size,
      runs: [...group.runs].sort((a, b) => a - b),
      lastSeen: group.lastSeen,
      listed: listed.some((entry) => entry.file === group.file && entry.test === group.test),
    }))
    .sort((a, b) => b.commits - a.commits || (a.lastSeen < b.lastSeen ? 1 : a.lastSeen > b.lastSeen ? -1 : 0));
}

/** @param {string} text */
export const markdownCell = (text) => text.replace(/[\\|]/g, "\\$&");

const gh = (path) =>
  execFileSync("gh", ["api", path], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });

function collectRecords(repo, days) {
  const since = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
  const runs = [];
  for (let page = 1; ; page++) {
    const batch = JSON.parse(gh(`repos/${repo}/actions/workflows/ci.yml/runs?per_page=100&page=${page}&created=>=${since}`)).workflow_runs;
    runs.push(...batch);
    if (batch.length < 100) break;
  }
  const records = [];
  for (const run of runs.filter((item) => item.run_attempt > 1 && item.conclusion === "success")) {
    for (let attempt = 1; attempt < run.run_attempt; attempt++) {
      const { jobs } = JSON.parse(gh(`repos/${repo}/actions/runs/${run.id}/attempts/${attempt}/jobs?per_page=100`));
      for (const job of jobs.filter((item) => item.conclusion === "failure" && item.name.startsWith("vitest"))) {
        for (const test of failedTests(gh(`repos/${repo}/actions/jobs/${job.id}/logs`))) {
          records.push({ ...test, run: run.id, attempt, sha: run.head_sha, at: run.created_at });
        }
      }
    }
  }
  return records;
}

/** The date of the last commit that changed `file` after `at`, or "no": such a commit can hold the fix. */
function changedAfter(file, at) {
  const last = execFileSync("git", ["log", "-1", "--format=%cI", "HEAD", "--", file], { cwd: ROOT, encoding: "utf8" }).trim();
  return last && Date.parse(last) > Date.parse(at) ? last.slice(0, 10) : "no";
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
  const days = Number(option("--days", 14));
  const repo = option("--repo", "seira-bot/seira");
  const minCommits = Number(option("--min-commits", 2));
  const found = flakyCandidates(collectRecords(repo, days), { minCommits, listed: loadRetryList() });
  if (found.length === 0) {
    console.log(`No test failed and then passed on a rerun of the same commit in the last ${days} days.`);
  } else {
    console.log("| Test | Commits | Runs | Last seen | Test file changed since | Listed |\n|---|---|---|---|---|---|");
    for (const item of found) {
      console.log(`| \`${item.file}\` > ${markdownCell(item.test)} | ${item.commits} | ${item.runs.join(", ")} | ${item.lastSeen.slice(0, 10)} | ${changedAfter(item.file, item.lastSeen)} | ${item.listed ? "yes" : "no"} |`);
    }
  }
}
