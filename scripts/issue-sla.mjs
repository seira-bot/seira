#!/usr/bin/env node
// Keeps open issues from sitting untouched for weeks (.github/workflows/issue-sla.yml).
//
// An open issue older than 3 days counts as overdue when nothing moves it: no open pull request closes it, no person
// or agent claims it, and it has no open sub-issue. An overdue issue gets the `overdue` label, and one tracking issue
// lists every overdue issue with the reason that holds it and the next step. The label goes once work starts.
// - A size L or XL issue without sub-issues gets `needs-split`: 3 days fit an S or M slice, not a whole feature.
// - A P3 issue with no claim, no pull request and no comment by a person or agent for 30 days closes as not planned.
//   Anyone can reopen it.
// The script installs no dependency and reads no secret: it needs GH_TOKEN with issues: write.
import { pathToFileURL } from "node:url";

const API = "https://api.github.com";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
export const SLA_DAYS = 3;
export const CLOSE_AFTER_DAYS = 30;
export const CLOSE_PRIORITIES = new Set(["P3"]);
export const OVERDUE = "overdue";
export const NEEDS_SPLIT = "needs-split";
export const TRACKER_TITLE = "Issues open longer than 3 days";
export const TRACKER_MARKER = "<!-- issue-sla:tracker -->";
export const CLOSE_MARKER = "<!-- issue-sla:closed -->";
const BOT_LOGIN = "github-actions[bot]";
const CLAIMS = ["claimed: agent", "claimed: human"];
const PRIORITIES = ["P0", "P1", "P2", "P3"];
const BIG = ["size: L", "size: XL"];

export const REASONS = [
  { key: "blocked", title: "Blocked", next: "Name the blocking issue or decision. Remove `blocked` when it is done, or close this issue." },
  { key: "assigned", title: "Assigned, but no pull request", next: "The assignee opens a pull request or unassigns." },
  { key: "split", title: "Too big for 3 days", next: "Split into sub-issues of size S or M, each with `agent-ready`." },
  { key: "security", title: "Needs a maintainer agent and a security review", next: "A maintainer agent takes it. Raskreia reviews the pull request." },
  { key: "ci", title: "CI work", next: "A maintainer agent takes it." },
  { key: "untriaged", title: "Not triaged", next: "Add a priority and a size, or close it." },
  { key: "not-ready", title: "Not agent-ready", next: "A maintainer adds `agent-ready`, takes it, or closes it." },
  { key: "queue", title: "Free in the agent queue", next: "Agents pick the oldest issue first (scripts/agent-pick.mjs)." },
];

const namesOf = (issue) => (issue.labels ?? []).map((label) => (typeof label === "string" ? label : label.name));
export const priorityOf = (labels) => PRIORITIES.find((name) => labels.includes(name)) ?? null;
const ms = (value) => new Date(value).getTime();
export const ageDays = (issue, now) => (now.getTime() - ms(issue.created_at)) / DAY;
const openSubIssues = (issue) => {
  const summary = issue.sub_issues_summary;
  return summary ? Math.max(0, (summary.total ?? 0) - (summary.completed ?? 0)) : 0;
};

// Why an issue moves, or null when nothing moves it.
export function movingReason(issue, linked) {
  const labels = namesOf(issue);
  if (linked.has(issue.number)) return "open pull request";
  if (CLAIMS.some((name) => labels.includes(name))) return "claimed";
  if (openSubIssues(issue) > 0) return "has open sub-issues";
  return null;
}

export function reasonOf(issue) {
  const labels = namesOf(issue);
  if (labels.includes("blocked")) return "blocked";
  if ((issue.assignees ?? []).length > 0) return "assigned";
  if (labels.includes(NEEDS_SPLIT) || BIG.some((name) => labels.includes(name))) return "split";
  if (labels.includes("needs-security-review")) return "security";
  if (labels.includes("area: ci")) return "ci";
  if (priorityOf(labels) === null) return "untriaged";
  if (!labels.includes("agent-ready")) return "not-ready";
  return "queue";
}

export function isOverdue(issue, linked, now) {
  return ageDays(issue, now) >= SLA_DAYS && movingReason(issue, linked) === null;
}

// A P3 issue that nobody touched for CLOSE_AFTER_DAYS. lastActivity is the last comment by a person or an agent.
export function closable(issue, linked, now, lastActivity) {
  const labels = namesOf(issue);
  if (!CLOSE_PRIORITIES.has(priorityOf(labels))) return false;
  if (labels.includes("blocked")) return false;
  if (movingReason(issue, linked) !== null || (issue.assignees ?? []).length > 0) return false;
  if (ageDays(issue, now) < CLOSE_AFTER_DAYS) return false;
  const last = lastActivity === null ? ms(issue.created_at) : ms(lastActivity);
  return now.getTime() - last >= CLOSE_AFTER_DAYS * DAY;
}

export const closeText = () =>
  `${CLOSE_MARKER}\nNo pull request, claim or comment came in for ${CLOSE_AFTER_DAYS} days, so this P3 issue closes as not planned to keep the backlog small. Reopen it, or comment, when someone wants to work on it.`;

const pad = (value) => String(value).padStart(2, "0");
const dateOf = (date) => `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
const timeOf = (date) => `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`;
const cell = (text) =>
  String(text)
    .replace(/[\\|]/g, "\\$&")
    .replace(/@/g, "@\u200b")
    .replace(/\s+/g, " ")
    .trim();

export function trackerBody(overdue, now) {
  const lines = [
    TRACKER_MARKER,
    `Open issues older than ${SLA_DAYS} days that no pull request, claim or open sub-issue moves. The issue SLA workflow updates this list every few hours and gives each one the \`${OVERDUE}\` label (scripts/issue-sla.mjs).`,
    "",
    `Updated ${dateOf(now)} ${timeOf(now)} UTC. ${overdue.length} overdue.`,
  ];
  if (overdue.length === 0) return [...lines, "", "Nothing is overdue."].join("\n");
  for (const reason of REASONS) {
    const items = overdue.filter((each) => each.reason === reason.key);
    if (items.length === 0) continue;
    lines.push("", `### ${reason.title} (${items.length})`, "", `Next step: ${reason.next}`, "", "| Issue | Priority | Age | Title |", "| --- | --- | --- | --- |");
    for (const item of items) {
      lines.push(`| #${item.number} | ${item.priority ?? "-"} | ${Math.floor(item.age)}d | ${cell(item.title)} |`);
    }
  }
  return lines.join("\n");
}

export function createApi({ token, repository, fetch: fetchImpl = globalThis.fetch }) {
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "seira-issue-sla",
  };
  async function call(method, path, body) {
    const response = await fetchImpl(`${API}${path}`, {
      method,
      headers: body === undefined ? headers : { ...headers, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) {
      const error = new Error(`GitHub API ${method} ${path} failed with HTTP ${response.status}`);
      error.status = response.status;
      throw error;
    }
    return response.status === 204 ? null : response.json();
  }
  return {
    repository,
    rest: (method, path, body) => call(method, path, body),
    async graphql(query, variables) {
      const answer = await call("POST", "/graphql", { query, variables });
      if (answer?.errors?.length) {
        const error = new Error("GitHub API POST /graphql failed with a GraphQL error");
        error.status = 200;
        throw error;
      }
      return answer.data;
    },
  };
}

async function listAll(api, path) {
  const all = [];
  for (let page = 1; ; page += 1) {
    const items = await api.rest("GET", `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
    all.push(...items);
    if (items.length < 100) return all;
  }
}

const OPEN_PULLS = `query($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, first: 50, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes { closingIssuesReferences(first: 20) { nodes { number repository { nameWithOwner } } } }
    }
  }
}`;

// Issue numbers that an open pull request of this repository closes.
export async function linkedIssues(api) {
  const [owner, name] = api.repository.split("/");
  const linked = new Set();
  let after = null;
  for (;;) {
    const data = await api.graphql(OPEN_PULLS, { owner, name, after });
    const pulls = data.repository.pullRequests;
    for (const pull of pulls.nodes) {
      for (const issue of pull.closingIssuesReferences.nodes) {
        if (issue.repository.nameWithOwner.toLowerCase() === api.repository.toLowerCase()) linked.add(issue.number);
      }
    }
    if (!pulls.pageInfo.hasNextPage) return linked;
    after = pulls.pageInfo.endCursor;
  }
}

const issuePath = (api, number) => `/repos/${api.repository}/issues/${number}`;

async function addLabel(api, number, name) {
  await api.rest("POST", `${issuePath(api, number)}/labels`, { labels: [name] });
}

async function removeLabel(api, number, name) {
  try {
    await api.rest("DELETE", `${issuePath(api, number)}/labels/${encodeURIComponent(name)}`);
  } catch (error) {
    if (error.status !== 404) throw error;
  }
}

async function lastActivityOf(api, number) {
  const comments = await listAll(api, `${issuePath(api, number)}/comments`);
  const human = comments.filter((each) => each.user?.login !== BOT_LOGIN);
  return human.length === 0 ? null : human[human.length - 1].created_at;
}

// Only the issue that this workflow opened. Anyone can open an issue with the same title and marker.
export const isTracker = (issue) =>
  issue.user?.login === BOT_LOGIN && issue.title === TRACKER_TITLE && String(issue.body ?? "").startsWith(TRACKER_MARKER);

async function upsertTracker(api, issues, body, log) {
  const found = issues.find(isTracker);
  if (found) {
    if (found.body !== body) await api.rest("PATCH", issuePath(api, found.number), { body });
    log(`tracker: #${found.number} updated`);
    return found.number;
  }
  const created = await api.rest("POST", `/repos/${api.repository}/issues`, { title: TRACKER_TITLE, body });
  log(`tracker: #${created.number} created`);
  return created.number;
}

export async function run({ api, now = new Date(), log = () => {}, close = true }) {
  const all = (await listAll(api, `/repos/${api.repository}/issues?state=open`)).filter((each) => !each.pull_request);
  const tracker = all.find(isTracker);
  const issues = all.filter((each) => each !== tracker);
  const linked = await linkedIssues(api);
  const overdue = [];
  for (const issue of issues) {
    const labels = namesOf(issue);
    if (close && CLOSE_PRIORITIES.has(priorityOf(labels)) && ageDays(issue, now) >= CLOSE_AFTER_DAYS) {
      if (closable(issue, linked, now, await lastActivityOf(api, issue.number))) {
        await api.rest("POST", `${issuePath(api, issue.number)}/comments`, { body: closeText() });
        await api.rest("PATCH", issuePath(api, issue.number), { state: "closed", state_reason: "not_planned" });
        await removeLabel(api, issue.number, OVERDUE);
        log(`closed: #${issue.number} (no activity for ${CLOSE_AFTER_DAYS} days)`);
        continue;
      }
    }
    if (!isOverdue(issue, linked, now)) {
      if (labels.includes(OVERDUE)) {
        await removeLabel(api, issue.number, OVERDUE);
        log(`moving: #${issue.number} (${movingReason(issue, linked) ?? "new"})`);
      }
      continue;
    }
    if (!labels.includes(OVERDUE)) await addLabel(api, issue.number, OVERDUE);
    const reason = reasonOf(issue);
    if (reason === "split" && !labels.includes(NEEDS_SPLIT)) await addLabel(api, issue.number, NEEDS_SPLIT);
    overdue.push({ number: issue.number, title: issue.title, priority: priorityOf(labels), age: ageDays(issue, now), reason });
  }
  overdue.sort((a, b) => (a.priority ?? "P9").localeCompare(b.priority ?? "P9") || b.age - a.age);
  log(`overdue: ${overdue.length} of ${issues.length}`);
  await upsertTracker(api, issues.concat(tracker ? [tracker] : []), trackerBody(overdue, now), log);
  return overdue;
}

export async function main(env = process.env) {
  try {
    for (const key of ["GITHUB_REPOSITORY", "GH_TOKEN"]) {
      if (!env[key]) throw new Error(`Missing environment variable ${key}.`);
    }
    const api = createApi({ token: env.GH_TOKEN, repository: env.GITHUB_REPOSITORY });
    await run({ api, log: (line) => console.log(line), close: env.ISSUE_SLA_CLOSE !== "off" });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
