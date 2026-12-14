import { pathToFileURL } from "node:url";

const API = "https://api.github.com";
const CODE_REVIEW = "seira-roctis[bot]";
const SECURITY_REVIEW = "seira-raskreia[bot]";
export const DEFAULT_REVIEWERS = [CODE_REVIEW];
export const EXCLUDED_LABELS = [
  "needs-security-review",
  "blocked",
  "P0",
  "human-window",
  "status:tunggu-rama",
  "stalled",
  "contributor: outside",
];
export const CI_CHECK = "CI";
export const CI_APP_ID = 15368;
export const MAX_MERGES = 1;
const PROTECTED = [/^\.github\//, /^(?:docs\/)?CODEOWNERS$/, /^scripts\//, /^package\.json$/];
const TEST_FILE = /\.(?:node-)?test\.[cm]?[jt]sx?$/;
const THREADS = `query($owner:String!, $name:String!, $number:Int!, $after:String) {
  repository(owner:$owner, name:$name) {
    pullRequest(number:$number) {
      headRefOid
      baseRefOid
      reviewDecision
      reviewThreads(first:100, after:$after) {
        nodes { isResolved }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`;

export function createApi({ token, fetch: fetchImpl = globalThis.fetch }) {
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "seira-auto-merge",
  };
  return {
    async rest(method, path, body) {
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
    },
  };
}

async function listPages(api, path) {
  const all = [];
  for (let page = 1; ; page += 1) {
    const items = await api.rest("GET", `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
    const list = Array.isArray(items) ? items : (items?.check_runs ?? []);
    all.push(...list);
    if (list.length < 100) return all;
  }
}

export function parseReviewers(text) {
  const names = String(text ?? "")
    .split(/[\s,]+/)
    .map((each) => each.trim())
    .filter(Boolean);
  return names.length > 0 ? names : DEFAULT_REVIEWERS;
}

function latestCI(checks, sha) {
  return checks
    .filter((run) => run.name === CI_CHECK && run.app?.id === CI_APP_ID && run.head_sha === sha)
    .sort((a, b) => b.id - a.id)[0];
}

function passed(ci) {
  return ci?.status === "completed" && ci.conclusion === "success";
}

async function reviewComplete(api, repository, pull) {
  const [owner, name] = repository.split("/");
  let after = null;
  for (;;) {
    const answer = await api.rest("POST", "/graphql", {
      query: THREADS, variables: { owner, name, number: pull.number, after },
    });
    const pr = answer?.data?.repository?.pullRequest;
    if (answer?.errors?.length || !pr || pr.headRefOid !== pull.head.sha || pr.baseRefOid !== pull.base.sha) return false;
    if (pr.reviewDecision !== "APPROVED") return false;
    const page = pr.reviewThreads;
    if (!Array.isArray(page?.nodes) || page.nodes.some((node) => node?.isResolved !== true)) return false;
    if (page.pageInfo?.hasNextPage === false) return true;
    const cursor = page.pageInfo?.endCursor;
    if (!cursor || cursor === after) return false;
    after = cursor;
  }
}

/** Returns null when the pull request may merge, or the reason it waits. */
export function holdReason({ pull, reviews, checks, files, reviewers, repository }) {
  if (pull.state !== "open") return "it is not open";
  if (pull.draft) return "it is a draft";
  if (pull.base?.ref !== "main") return "it does not target main";
  if (!repository || pull.head?.repo?.full_name !== repository) return "it comes from another repository";
  if (/^\s*release\s+v/i.test(pull.title)) return "a maintainer merges release pull requests";
  const held = (pull.labels ?? []).map((label) => label.name).filter((name) => EXCLUDED_LABELS.includes(name));
  if (held.length > 0) return `it has the label ${held.join(", ")}`;
  if (pull.mergeable !== true) return "GitHub cannot merge it yet";
  if (!files.length || files.length !== pull.changed_files || files.some((file) => !file.filename)) return "the file list is incomplete";
  const touched = files.flatMap((file) => [file.filename, file.previous_filename].filter(Boolean));
  const guarded = touched.find((name) => PROTECTED.some((pattern) => pattern.test(name)));
  if (guarded !== undefined) return `it changes ${guarded}, which a person reviews`;

  const head = pull.head.sha;
  const latest = new Map();
  for (const review of [...reviews].sort((a, b) => Date.parse(a.submitted_at) - Date.parse(b.submitted_at))) {
    if (!["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(review.state)) continue;
    latest.set(review.user?.login, review);
  }
  const asking = [...latest.values()].filter((review) => review.state === "CHANGES_REQUESTED").map((review) => review.user?.login);
  if (asking.length > 0) return `${asking.join(", ")} asked for changes`;
  const required = new Set([CODE_REVIEW, ...reviewers]);
  if (!touched.every((name) => TEST_FILE.test(name))) required.add(SECURITY_REVIEW);
  for (const name of required) {
    const review = latest.get(name);
    if (review?.state !== "APPROVED" || review.commit_id !== head) return `${name} must approve its head commit`;
  }

  const ci = latestCI(checks, head);
  if (ci === undefined) return "the CI check has not run on its head commit";
  if (!passed(ci)) return "the CI check did not pass on its head commit";
  return null;
}

export async function run({ api, repository, reviewers, log, max = MAX_MERGES }) {
  const open = await listPages(api, `/repos/${repository}/pulls?state=open&base=main&sort=created&direction=asc`);
  let merged = 0;
  for (const listed of open) {
    if (merged >= max) {
      log(`Merged ${max} pull requests. The next run continues.`);
      break;
    }
    if (listed.draft) continue;
    if ((listed.labels ?? []).some((label) => EXCLUDED_LABELS.includes(label.name))) continue;
    const pull = await api.rest("GET", `/repos/${repository}/pulls/${listed.number}`);
    const head = pull.head.sha;
    const [reviews, checks, files] = await Promise.all([
      listPages(api, `/repos/${repository}/pulls/${pull.number}/reviews`),
      listPages(api, `/repos/${repository}/commits/${head}/check-runs?check_name=${CI_CHECK}`),
      listPages(api, `/repos/${repository}/pulls/${pull.number}/files`),
    ]);
    const reason = holdReason({ pull, reviews, checks, files, reviewers, repository });
    if (reason !== null) {
      log(`#${pull.number} waits: ${reason}.`);
      continue;
    }
    if (!(await reviewComplete(api, repository, pull))) {
      log(`#${pull.number} waits for approval and resolved review threads on the same commits.`);
      continue;
    }
    const main = await api.rest("GET", `/repos/${repository}/git/ref/heads/main`);
    const sha = main?.object?.sha;
    if (!sha || sha !== pull.base.sha) {
      log("The main commit changed. The next run checks the new commit.");
      break;
    }
    const baseChecks = await listPages(api, `/repos/${repository}/commits/${sha}/check-runs?check_name=${CI_CHECK}`);
    if (!passed(latestCI(baseChecks, sha))) {
      log("Wait for CI to pass on the main commit.");
      break;
    }
    try {
      const result = await api.rest("PUT", `/repos/${repository}/pulls/${pull.number}/merge`, { merge_method: "squash", sha: head });
      if (result?.merged !== true) {
        log(`#${pull.number} is still open.`);
        break;
      }
      merged += 1;
      log(`#${pull.number} merged at ${head}.`);
    } catch (error) {
      log(`#${pull.number} did not merge: HTTP ${error.status ?? "error"}.`);
    }
  }
  if (merged === 0) log("No pull request merged in this run.");
  return merged;
}

export async function main(env = process.env) {
  try {
    for (const key of ["GITHUB_REPOSITORY", "GH_TOKEN"]) {
      if (!env[key]) throw new Error(`Missing environment variable ${key}.`);
    }
    await run({
      api: createApi({ token: env.GH_TOKEN }),
      repository: env.GITHUB_REPOSITORY,
      reviewers: parseReviewers(env.AUTO_MERGE_REVIEWERS),
      log: (line) => console.log(line),
    });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
