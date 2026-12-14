import { describe, expect, it } from "vitest";

import { CI_APP_ID, DEFAULT_REVIEWERS, holdReason, parseReviewers, run } from "./auto-merge.mjs";

const REPO = "seira-bot/seira";
const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const ROCTIS = "seira-roctis[bot]";
const RASKREIA = "seira-raskreia[bot]";

const pull = (extra = {}) => ({
  number: 10,
  node_id: `PR_${extra.number ?? 10}`,
  state: "open",
  draft: false,
  base: { ref: "main", sha: OLD },
  head: { sha: HEAD, repo: { full_name: REPO } },
  title: "Update the panel",
  changed_files: 1,
  labels: [],
  mergeable: true,
  ...extra,
});
const review = (login, state, commit = HEAD, at = "2026-12-10T10:00:00Z") => ({ user: { login }, state, commit_id: commit, submitted_at: at });
const ci = (extra = {}) => ({ id: 1, name: "CI", app: { id: CI_APP_ID }, head_sha: HEAD, status: "completed", conclusion: "success", ...extra });
const approvals = () => [review(ROCTIS, "APPROVED"), review(RASKREIA, "APPROVED")];
const ready = (extra = {}) => ({
  pull: pull(),
  reviews: approvals(),
  repository: REPO,
  checks: [ci()],
  files: [{ filename: "src/app.ts" }],
  reviewers: DEFAULT_REVIEWERS,
  ...extra,
});

describe("holdReason", () => {
  it("lets a pull request merge when a listed reviewer approved its head and CI passed on it", () => {
    expect(holdReason(ready())).toBeNull();
  });

  it("holds a pull request with a label that needs a person, such as needs-security-review", () => {
    for (const name of ["needs-security-review", "blocked", "P0", "contributor: outside"]) {
      expect(holdReason(ready({ pull: pull({ labels: [{ name }] }) })), name).toContain(name);
    }
  });

  it("holds a draft, a pull request into another branch, a closed one and one that GitHub cannot merge yet", () => {
    expect(holdReason(ready({ pull: pull({ draft: true }) }))).toBe("it is a draft");
    expect(holdReason(ready({ pull: pull({ base: { ref: "release" } }) }))).toBe("it does not target main");
    expect(holdReason(ready({ pull: pull({ state: "closed" }) }))).toBe("it is not open");
    expect(holdReason(ready({ pull: pull({ mergeable: null }) }))).toBe("GitHub cannot merge it yet");
    expect(holdReason(ready({ pull: pull({ mergeable: false }) }))).toBe("GitHub cannot merge it yet");
  });

  it("holds a pull request whose approval is on an older commit, or comes from a reviewer who is not listed", () => {
    expect(holdReason(ready({ reviews: [review(ROCTIS, "APPROVED", OLD)] }))).toBe(`${ROCTIS} must approve its head commit`);
    expect(holdReason(ready({ reviews: [review("someone", "APPROVED")] }))).toBe(`${ROCTIS} must approve its head commit`);
  });

  it("holds a pull request while any reviewer's latest review asks for changes, and lets it go once that reviewer approves", () => {
    const asking = [review(ROCTIS, "APPROVED"), review("seira-raskreia[bot]", "CHANGES_REQUESTED", OLD, "2026-12-10T09:00:00Z")];
    expect(holdReason(ready({ reviews: asking }))).toBe("seira-raskreia[bot] asked for changes");
    const later = [...asking, review("seira-raskreia[bot]", "APPROVED", HEAD, "2026-12-10T11:00:00Z")];
    expect(holdReason(ready({ reviews: later }))).toBeNull();
    const dismissed = [...asking, review("seira-raskreia[bot]", "DISMISSED", OLD, "2026-12-10T11:00:00Z")];
    expect(holdReason(ready({ reviews: dismissed }))).toContain(RASKREIA);
  });

  it("requires each role on the head and allows only test files without security approval", () => {
    const reviews = [review(ROCTIS, "APPROVED")];
    expect(holdReason(ready({ reviews }))).toContain(RASKREIA);
    expect(holdReason(ready({ reviews: [...reviews, review(RASKREIA, "APPROVED", OLD)] }))).toContain(RASKREIA);
    expect(holdReason(ready({ reviews, files: [{ filename: "src/panel.test.tsx" }] }))).toBeNull();
    expect(holdReason(ready({ reviews, files: [{ filename: "server/auth.ts" }] }))).toContain(RASKREIA);
    expect(holdReason(ready({ reviews, files: [{ filename: "server/auth.test.ts", previous_filename: "server/auth.ts" }] }))).toContain(RASKREIA);
    expect(holdReason(ready({ reviewers: ["extra"] }))).toContain("extra");
    expect(holdReason(ready({ reviewers: ["extra"], reviews: [review("extra", "APPROVED")] }))).toContain(ROCTIS);
  });

  it("holds forks, releases, missing files and changes to privileged scripts", () => {
    for (const repo of [null, { full_name: "fork/seira" }]) {
      expect(holdReason(ready({ pull: pull({ head: { sha: HEAD, repo } }) }))).toContain("another repository");
    }
    expect(holdReason(ready({ pull: pull({ title: "Release v1.2.3" }) }))).toContain("maintainer");
    expect(holdReason(ready({ pull: pull({ changed_files: 2 }) }))).toContain("incomplete");
    for (const filename of ["package.json", "scripts/auto-merge.mjs", "scripts/milestones.mjs", "scripts/ci-workflow.test.ts"]) {
      expect(holdReason(ready({ files: [{ filename }] }))).toContain(filename);
    }
  });

  it("holds a pull request until the newest CI check from GitHub Actions passed on its head commit", () => {
    expect(holdReason(ready({ checks: [] }))).toBe("the CI check has not run on its head commit");
    expect(holdReason(ready({ checks: [ci({ status: "in_progress", conclusion: null })] }))).toBe("the CI check did not pass on its head commit");
    expect(holdReason(ready({ checks: [ci({ id: 1 }), ci({ id: 2, conclusion: "failure" })] }))).toBe("the CI check did not pass on its head commit");
    expect(holdReason(ready({ checks: [ci({ app: { id: 1 } })] }))).toBe("the CI check has not run on its head commit");
    expect(holdReason(ready({ checks: [ci({ head_sha: OLD })] }))).toBe("the CI check has not run on its head commit");
  });

  it("holds a pull request that changes a workflow or CODEOWNERS, also by a rename", () => {
    expect(holdReason(ready({ files: [{ filename: ".github/workflows/ci.yml" }] }))).toContain(".github/workflows/ci.yml");
    expect(holdReason(ready({ files: [{ filename: "CODEOWNERS" }] }))).toContain("CODEOWNERS");
    expect(holdReason(ready({ files: [{ filename: "docs/x.md", previous_filename: ".github/CODEOWNERS" }] }))).toContain(".github/CODEOWNERS");
  });
});

describe("parseReviewers", () => {
  it("reads a comma or space separated list, and falls back to the default when it is empty", () => {
    expect(parseReviewers("a[bot], b c")).toEqual(["a[bot]", "b", "c"]);
    expect(parseReviewers("")).toEqual(DEFAULT_REVIEWERS);
    expect(parseReviewers(undefined)).toEqual(DEFAULT_REVIEWERS);
  });
});

function fakeApi({ pulls, reviews = {}, checks = {}, files = {}, main = OLD, baseCI = [ci({ head_sha: OLD })],
  decision = "APPROVED", pages = [[]], errors = [], queue = {}, admission }) {
  const calls = [];
  const api = {
    async rest(method, path, body) {
      calls.push({ method, path, body });
      if (method === "GET" && path.endsWith("/git/ref/heads/main")) return { object: { sha: main } };
      if (method === "POST" && path === "/graphql") {
        if (body.query.startsWith("mutation")) {
          const entry = {
            id: "entry", mergeQueue: { id: "queue" },
            pullRequest: { id: body.variables.id, headRefOid: body.variables.head },
          };
          if (admission) return admission(entry);
          return { data: { enqueuePullRequest: { mergeQueueEntry: entry } } };
        }
        const index = Number(body.variables.after ?? 0);
        const pageInfo = { hasNextPage: index + 1 < pages.length, endCursor: String(index + 1) };
        const reviewThreads = { nodes: pages[index], pageInfo };
        const pullRequest = {
          id: `PR_${body.variables.number}`, headRefOid: HEAD, baseRefOid: OLD, reviewDecision: decision, reviewThreads,
          isMergeQueueEnabled: true, isInMergeQueue: false,
          mergeQueue: { id: "queue", configuration: { mergeMethod: "SQUASH", mergingStrategy: "ALLGREEN" } },
          ...queue,
        };
        return { errors, data: { repository: { pullRequest } } };
      }
      let match;
      if (method === "GET" && /\/pulls\?state=open/.test(path)) return path.endsWith("page=1") ? pulls : [];
      if (method === "GET" && (match = /\/pulls\/(\d+)$/.exec(path))) return pulls.find((each) => each.number === Number(match[1]));
      if (method === "GET" && (match = /\/pulls\/(\d+)\/reviews/.exec(path))) return reviews[match[1]] ?? [];
      if (method === "GET" && (match = /\/pulls\/(\d+)\/files/.exec(path))) return files[match[1]] ?? [{ filename: "src/a.ts" }];
      if (method === "GET" && (match = /\/commits\/(\w+)\/check-runs/.exec(path))) return { check_runs: match[1] === OLD ? baseCI : checks[match[1]] ?? [] };
      throw new Error(`unexpected ${method} ${path}`);
    },
  };
  return { api, calls, mutations: () => calls.filter((call) => call.body?.query?.startsWith("mutation")) };
}

describe("run", () => {
  it("queues one reviewed head without a direct merge and skips holds", async () => {
    const fake = fakeApi({
      pulls: [pull({ number: 1 }), pull({ number: 2, labels: [{ name: "needs-security-review" }] }), pull({ number: 3 })],
      reviews: { 1: [review(ROCTIS, "APPROVED", OLD)], 3: approvals() },
      checks: { [HEAD]: [ci()] },
    });
    const lines = [];
    expect(await run({ api: fake.api, repository: REPO, reviewers: DEFAULT_REVIEWERS, log: (line) => lines.push(line) })).toBe(1);
    expect(fake.mutations()).toEqual([{
      method: "POST", path: "/graphql",
      body: { query: expect.stringContaining("enqueuePullRequest(input:{pullRequestId:$id, expectedHeadOid:$head})"), variables: { id: "PR_3", head: HEAD } },
    }]);
    expect(lines).toContain(`#1 waits: ${ROCTIS} must approve its head commit.`);
    expect(lines.at(-1)).toContain("Queued #3");
    expect(fake.calls.some((call) => call.path === `/repos/${REPO}/pulls/2`)).toBe(false);
  });

  const batch = (extra = {}) => fakeApi({
    pulls: [pull({ number: 1 }), pull({ number: 2 })],
    reviews: { 1: approvals(), 2: approvals() },
    checks: { [HEAD]: [ci()] },
    ...extra,
  });
  const execute = (fake) => run({ api: fake.api, repository: REPO, reviewers: DEFAULT_REVIEWERS, log: () => {} });

  it("requires a successful check on the current main commit before queue admission", async () => {
    for (const state of [
      { baseCI: [] }, { baseCI: [ci({ head_sha: OLD, conclusion: "failure" })] },
      { baseCI: [ci({ head_sha: OLD, status: "in_progress" })] }, { main: HEAD },
    ]) {
      const fake = batch(state);
      expect(await execute(fake)).toBe(0);
      expect(fake.mutations()).toEqual([]);
    }
  });

  it("requires GitHub approval and complete review data on every page", async () => {
    for (const state of [
      { pages: [[{ isResolved: true }], [{ isResolved: false }]] }, { decision: "REVIEW_REQUIRED" },
      { errors: [{ message: "partial data" }] }, { pages: [null] },
    ]) {
      const fake = batch(state);
      expect(await execute(fake)).toBe(0);
      expect(fake.mutations()).toEqual([]);
    }
  });

  it("requires a protected squash queue with successful checks on each merge group", async () => {
    for (const queue of [
      { isMergeQueueEnabled: false }, { isInMergeQueue: true }, { mergeQueue: null },
      { mergeQueue: { id: "queue", configuration: { mergeMethod: "SQUASH", mergingStrategy: "HEADGREEN" } } },
      { mergeQueue: { id: "queue", configuration: { mergeMethod: "MERGE", mergingStrategy: "ALLGREEN" } } },
      { id: "another-pr" }, { headRefOid: OLD }, { baseRefOid: HEAD },
    ]) {
      const fake = batch({ queue });
      expect(await execute(fake)).toBe(0);
      expect(fake.mutations()).toEqual([]);
    }
  });

  it("leaves the final base check to the queue when main moves after CI passes", async () => {
    const next = "c".repeat(40);
    const fake = batch({
      pages: [[{ isResolved: true }], []],
      admission: (entry) => ({ data: { enqueuePullRequest: { mergeQueueEntry: { ...entry, baseCommit: { oid: next } } } } }),
    });
    expect(await execute(fake)).toBe(1);
    expect(fake.mutations()).toHaveLength(1);
    expect(fake.calls.filter((call) => call.method === "PUT")).toEqual([]);
    expect(fake.calls.some((call) => call.path.endsWith("/pulls/2"))).toBe(false);
  });

  it("stops on missing or invalid admission data without a second request or a direct merge", async () => {
    for (const admission of [
      () => { throw new Error("HTTP 403"); },
      () => ({ data: { enqueuePullRequest: null } }),
      (entry) => ({ errors: [{ message: "refused" }], data: { enqueuePullRequest: { mergeQueueEntry: entry } } }),
      (entry) => ({ data: { enqueuePullRequest: { mergeQueueEntry: { ...entry, id: null } } } }),
      (entry) => ({ data: { enqueuePullRequest: { mergeQueueEntry: { ...entry, mergeQueue: { id: "another" } } } } }),
      (entry) => ({ data: { enqueuePullRequest: { mergeQueueEntry: { ...entry, pullRequest: { id: "PR_1", headRefOid: OLD } } } } }),
    ]) {
      const fake = batch({ admission });
      await expect(execute(fake)).rejects.toThrow(/HTTP 403|did not confirm/);
      expect(fake.mutations()).toHaveLength(1);
      expect(fake.calls.filter((call) => call.method === "PUT")).toEqual([]);
    }
  });
});
