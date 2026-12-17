import { describe, expect, it } from "vitest";

import {
  CLOSE_MARKER,
  NEEDS_SPLIT,
  OVERDUE,
  TRACKER_MARKER,
  TRACKER_TITLE,
  closable,
  isOverdue,
  linkedIssues,
  movingReason,
  reasonOf,
  run,
  trackerBody,
} from "./issue-sla.mjs";

const REPO = "seira-bot/seira";
const DAY = 86_400_000;
const NOW = new Date("2026-12-17T00:00:00Z");
const daysAgo = (days) => new Date(NOW.getTime() - days * DAY).toISOString();
const issue = (number, { age = 5, labels = ["P2", "size: S", "agent-ready"], ...rest } = {}) => ({
  number,
  title: `Issue ${number}`,
  created_at: daysAgo(age),
  labels: labels.map((name) => ({ name })),
  assignees: [],
  ...rest,
});

function fakeApi({ issues = [], closing = {}, comments = {} } = {}) {
  const calls = [];
  const api = {
    repository: REPO,
    async rest(method, path, body) {
      calls.push({ method, path, body });
      let match;
      if (method === "GET" && (match = /\/issues\?state=open&per_page=100&page=(\d+)$/.exec(path))) {
        const page = Number(match[1]);
        return issues.slice((page - 1) * 100, page * 100);
      }
      if (method === "GET" && (match = /\/issues\/(\d+)\/comments\?per_page=100&page=1$/.exec(path))) return comments[match[1]] ?? [];
      if (method === "POST" && path.endsWith("/issues")) return { number: 999 };
      return {};
    },
    async graphql(query, variables) {
      calls.push({ method: "POST", path: "/graphql", variables });
      const nodes = Object.entries(closing).map(([, numbers]) => ({
        closingIssuesReferences: { nodes: numbers.map((number) => ({ number, repository: { nameWithOwner: REPO } })) },
      }));
      return { repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } };
    },
  };
  return { api, calls, writes: () => calls.filter((call) => call.method !== "GET" && call.path !== "/graphql") };
}

describe("overdue rules", () => {
  it("counts an issue overdue only after 3 days without a pull request, claim or open sub-issue", () => {
    expect(isOverdue(issue(1, { age: 2.9 }), new Set(), NOW)).toBe(false);
    expect(isOverdue(issue(1, { age: 3 }), new Set(), NOW)).toBe(true);
    expect(isOverdue(issue(1), new Set([1]), NOW)).toBe(false);
    expect(isOverdue(issue(1, { labels: ["P2", "claimed: agent"] }), new Set(), NOW)).toBe(false);
    expect(isOverdue(issue(1, { labels: ["P2", "claimed: human"] }), new Set(), NOW)).toBe(false);
    expect(isOverdue(issue(1, { sub_issues_summary: { total: 3, completed: 1 } }), new Set(), NOW)).toBe(false);
    expect(isOverdue(issue(1, { sub_issues_summary: { total: 3, completed: 3 } }), new Set(), NOW)).toBe(true);
  });

  it("names what moves an issue", () => {
    expect(movingReason(issue(1), new Set([1]))).toBe("open pull request");
    expect(movingReason(issue(1), new Set())).toBeNull();
  });

  it("picks the first reason that holds an issue", () => {
    expect(reasonOf(issue(1, { labels: ["P1", "blocked", "size: L"] }))).toBe("blocked");
    expect(reasonOf(issue(1, { assignees: [{ login: "someone" }] }))).toBe("assigned");
    expect(reasonOf(issue(1, { labels: ["P2", "size: L", "needs-security-review"] }))).toBe("split");
    expect(reasonOf(issue(1, { labels: ["P2", "size: M", "needs-security-review"] }))).toBe("security");
    expect(reasonOf(issue(1, { labels: ["P2", "size: S", "area: ci"] }))).toBe("ci");
    expect(reasonOf(issue(1, { labels: ["size: S"] }))).toBe("untriaged");
    expect(reasonOf(issue(1, { labels: ["P3", "size: S"] }))).toBe("not-ready");
    expect(reasonOf(issue(1))).toBe("queue");
  });

  it("closes only a P3 issue that nobody touched for 30 days", () => {
    const old = issue(1, { age: 31, labels: ["P3", "size: S"] });
    expect(closable(old, new Set(), NOW, null)).toBe(true);
    expect(closable(old, new Set(), NOW, daysAgo(29))).toBe(false);
    expect(closable(old, new Set([1]), NOW, null)).toBe(false);
    expect(closable({ ...old, assignees: [{ login: "someone" }] }, new Set(), NOW, null)).toBe(false);
    expect(closable(issue(1, { age: 31, labels: ["P2"] }), new Set(), NOW, null)).toBe(false);
    expect(closable(issue(1, { age: 29, labels: ["P3"] }), new Set(), NOW, null)).toBe(false);
    expect(closable(issue(1, { age: 31, labels: ["P3", "blocked"] }), new Set(), NOW, null)).toBe(false);
  });
});

describe("tracker body", () => {
  it("groups overdue issues by reason with the next step, and escapes titles", () => {
    const body = trackerBody(
      [
        { number: 5, title: "a | b \\ c @someone", priority: "P1", age: 4.2, reason: "blocked" },
        { number: 6, title: "c", priority: null, age: 10, reason: "queue" },
      ],
      NOW,
    );
    expect(body.startsWith(TRACKER_MARKER)).toBe(true);
    expect(body).toContain("2 overdue.");
    expect(body).toContain("### Blocked (1)");
    expect(body).toContain("| #5 | P1 | 4d | a \\| b \\\\ c @\u200bsomeone |");
    expect(body).toContain("| #6 | - | 10d | c |");
    expect(body).not.toContain("### CI work");
  });

  it("says so when nothing is overdue", () => {
    expect(trackerBody([], NOW)).toContain("Nothing is overdue.");
  });
});

describe("run", () => {
  it("labels overdue issues, asks to split a big one, clears the label once work starts and creates the tracker", async () => {
    const { api, writes } = fakeApi({
      issues: [
        issue(1),
        issue(2, { labels: ["P2", "size: L"] }),
        issue(3, { labels: ["P2", "size: S", "agent-ready", OVERDUE] }),
        issue(4, { age: 1 }),
        { ...issue(5), pull_request: {} },
      ],
      closing: { 10: [3] },
    });
    const overdue = await run({ api, now: NOW });
    expect(overdue.map((each) => each.number).sort()).toEqual([1, 2]);
    expect(writes()).toEqual(
      expect.arrayContaining([
        { method: "POST", path: `/repos/${REPO}/issues/1/labels`, body: { labels: [OVERDUE] } },
        { method: "POST", path: `/repos/${REPO}/issues/2/labels`, body: { labels: [OVERDUE] } },
        { method: "POST", path: `/repos/${REPO}/issues/2/labels`, body: { labels: [NEEDS_SPLIT] } },
        { method: "DELETE", path: `/repos/${REPO}/issues/3/labels/${encodeURIComponent(OVERDUE)}`, body: undefined },
      ]),
    );
    const created = writes().find((call) => call.path === `/repos/${REPO}/issues`);
    expect(created.body.title).toBe(TRACKER_TITLE);
    expect(writes().some((call) => /\/issues\/(4|5)\//.test(call.path))).toBe(false);
  });

  it("updates the existing tracker in place and leaves it out of the list", async () => {
    const tracker = { ...issue(50, { labels: [] }), title: TRACKER_TITLE, body: `${TRACKER_MARKER}\nold`, user: { login: "github-actions[bot]" } };
    const { api, writes } = fakeApi({ issues: [tracker, issue(1, { labels: ["P2", "agent-ready", OVERDUE] })] });
    const overdue = await run({ api, now: NOW });
    expect(overdue.map((each) => each.number)).toEqual([1]);
    expect(writes()).toHaveLength(1);
    expect(writes()[0]).toMatchObject({ method: "PATCH", path: `/repos/${REPO}/issues/50` });
  });

  it("ignores a look-alike tracker that a person opened and creates the real one", async () => {
    const fake = { ...issue(60, { labels: [] }), title: TRACKER_TITLE, body: `${TRACKER_MARKER}\nfake`, user: { login: "someone" } };
    const { api, writes } = fakeApi({ issues: [fake] });
    await run({ api, now: NOW });
    expect(writes().some((call) => call.path === `/repos/${REPO}/issues/60`)).toBe(false);
    expect(writes().find((call) => call.path === `/repos/${REPO}/issues`).body.title).toBe(TRACKER_TITLE);
  });

  it("closes an idle P3 issue as not planned, and keeps one with a recent comment", async () => {
    const { api, writes } = fakeApi({
      issues: [issue(1, { age: 40, labels: ["P3", OVERDUE] }), issue(2, { age: 40, labels: ["P3"] })],
      comments: {
        1: [{ user: { login: "github-actions[bot]" }, created_at: daysAgo(1) }],
        2: [{ user: { login: "someone" }, created_at: daysAgo(5) }],
      },
    });
    const overdue = await run({ api, now: NOW });
    expect(overdue.map((each) => each.number)).toEqual([2]);
    const closed = writes().filter((call) => call.path === `/repos/${REPO}/issues/1`);
    expect(closed).toEqual([{ method: "PATCH", path: `/repos/${REPO}/issues/1`, body: { state: "closed", state_reason: "not_planned" } }]);
    expect(writes().find((call) => call.path.endsWith("/issues/1/comments")).body.body).toContain(CLOSE_MARKER);
  });

  it("closes nothing when closing is off", async () => {
    const { api, writes } = fakeApi({ issues: [issue(1, { age: 40, labels: ["P3"] })] });
    await run({ api, now: NOW, close: false });
    expect(writes().some((call) => call.body?.state === "closed")).toBe(false);
  });
});

describe("linkedIssues", () => {
  it("collects the issues of this repository that open pull requests close", async () => {
    const api = {
      repository: REPO,
      graphql: async (query, { after }) => ({
        repository: {
          pullRequests:
            after === null
              ? { pageInfo: { hasNextPage: true, endCursor: "x" }, nodes: [{ closingIssuesReferences: { nodes: [{ number: 1, repository: { nameWithOwner: REPO } }, { number: 2, repository: { nameWithOwner: "other/repo" } }] } }] }
              : { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ closingIssuesReferences: { nodes: [{ number: 3, repository: { nameWithOwner: REPO } }] } }] },
        },
      }),
    };
    expect([...(await linkedIssues(api))].sort()).toEqual([1, 3]);
  });
});
