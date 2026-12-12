import { describe, expect, it } from "vitest";

import { CI_APP_ID, DEFAULT_REVIEWERS, holdReason, parseReviewers, run } from "./auto-merge.mjs";

const REPO = "seira-bot/seira";
const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const ROCTIS = "seira-roctis[bot]";

const pull = (extra = {}) => ({
  number: 10,
  state: "open",
  draft: false,
  base: { ref: "main" },
  head: { sha: HEAD },
  labels: [],
  mergeable: true,
  ...extra,
});
const review = (login, state, commit = HEAD, at = "2026-12-10T10:00:00Z") => ({ user: { login }, state, commit_id: commit, submitted_at: at });
const ci = (extra = {}) => ({ id: 1, name: "CI", app: { id: CI_APP_ID }, head_sha: HEAD, status: "completed", conclusion: "success", ...extra });
const ready = (extra = {}) => ({
  pull: pull(),
  reviews: [review(ROCTIS, "APPROVED")],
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
    expect(holdReason(ready({ reviews: [review(ROCTIS, "APPROVED", OLD)] }))).toBe("no listed reviewer approved its head commit");
    expect(holdReason(ready({ reviews: [review("someone", "APPROVED")] }))).toBe("no listed reviewer approved its head commit");
  });

  it("holds a pull request while any reviewer's latest review asks for changes, and lets it go once that reviewer approves", () => {
    const asking = [review(ROCTIS, "APPROVED"), review("seira-raskreia[bot]", "CHANGES_REQUESTED", OLD, "2026-12-10T09:00:00Z")];
    expect(holdReason(ready({ reviews: asking }))).toBe("seira-raskreia[bot] asked for changes");
    const later = [...asking, review("seira-raskreia[bot]", "APPROVED", HEAD, "2026-12-10T11:00:00Z")];
    expect(holdReason(ready({ reviews: later }))).toBeNull();
    const dismissed = [...asking, review("seira-raskreia[bot]", "DISMISSED", OLD, "2026-12-10T11:00:00Z")];
    expect(holdReason(ready({ reviews: dismissed }))).toBeNull();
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

function fakeApi({ pulls, reviews = {}, checks = {}, files = {}, refuse = [] }) {
  const calls = [];
  const api = {
    async rest(method, path, body) {
      calls.push({ method, path, body });
      let match;
      if (method === "GET" && /\/pulls\?state=open/.test(path)) return path.endsWith("page=1") ? pulls : [];
      if (method === "GET" && (match = /\/pulls\/(\d+)$/.exec(path))) return pulls.find((each) => each.number === Number(match[1]));
      if (method === "GET" && (match = /\/pulls\/(\d+)\/reviews/.exec(path))) return reviews[match[1]] ?? [];
      if (method === "GET" && (match = /\/pulls\/(\d+)\/files/.exec(path))) return files[match[1]] ?? [{ filename: "src/a.ts" }];
      if (method === "GET" && (match = /\/commits\/(\w+)\/check-runs/.exec(path))) return { check_runs: checks[match[1]] ?? [] };
      if (method === "PUT" && (match = /\/pulls\/(\d+)\/merge$/.exec(path))) {
        if (refuse.includes(Number(match[1]))) {
          const error = new Error("refused");
          error.status = 405;
          throw error;
        }
        return { merged: true };
      }
      throw new Error(`unexpected ${method} ${path}`);
    },
  };
  return { api, calls, merges: () => calls.filter((call) => call.method === "PUT") };
}

describe("run", () => {
  it("merges each finished pull request by squash at its head commit, and skips the others", async () => {
    const fake = fakeApi({
      pulls: [pull({ number: 1 }), pull({ number: 2 }), pull({ number: 3, labels: [{ name: "needs-security-review" }] })],
      reviews: { 1: [review(ROCTIS, "APPROVED")], 2: [review(ROCTIS, "APPROVED", OLD)], 3: [review(ROCTIS, "APPROVED")] },
      checks: { [HEAD]: [ci()] },
    });
    const lines = [];
    expect(await run({ api: fake.api, repository: REPO, reviewers: DEFAULT_REVIEWERS, log: (line) => lines.push(line) })).toBe(1);
    expect(fake.merges()).toEqual([{ method: "PUT", path: `/repos/${REPO}/pulls/1/merge`, body: { merge_method: "squash", sha: HEAD } }]);
    expect(lines).toContain("#2 waits: no listed reviewer approved its head commit.");
    expect(fake.calls.some((call) => call.path === `/repos/${REPO}/pulls/3`)).toBe(false);
  });

  it("goes on after a refused merge and stops after the limit", async () => {
    const pulls = [1, 2, 3].map((number) => pull({ number }));
    const reviews = Object.fromEntries([1, 2, 3].map((number) => [number, [review(ROCTIS, "APPROVED")]]));
    const fake = fakeApi({ pulls, reviews, checks: { [HEAD]: [ci()] }, refuse: [1] });
    const lines = [];
    expect(await run({ api: fake.api, repository: REPO, reviewers: DEFAULT_REVIEWERS, log: (line) => lines.push(line), max: 1 })).toBe(1);
    expect(lines).toContain("#1 did not merge: HTTP 405.");
    expect(lines).toContain("#2 merged at " + HEAD + ".");
    expect(fake.merges().map((call) => call.path)).toEqual([`/repos/${REPO}/pulls/1/merge`, `/repos/${REPO}/pulls/2/merge`]);
  });
});
