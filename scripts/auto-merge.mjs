// Merges an open pull request into main once the agents have finished with it (docs/ci.md#automatic-merge).
// A pull request merges only when every rule below holds; any other pull request stays for a person.
// - It targets main, is not a draft and GitHub can merge it.
// - A reviewer from AUTO_MERGE_REVIEWERS approved its head commit, and no reviewer's latest review asks for changes.
// - The `CI` check passed on its head commit.
// - It has no label that holds a merge (EXCLUDED_LABELS), such as needs-security-review.
// - It changes no file under .github/ and not CODEOWNERS.
// The merge names the head commit, so a push after the checks cannot slip in.
import { pathToFileURL } from "node:url";

const API = "https://api.github.com";
export const DEFAULT_REVIEWERS = ["seira-roctis[bot]"];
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
export const MAX_MERGES = 5;
const PROTECTED = [/^\.github\//, /^CODEOWNERS$/, /^docs\/CODEOWNERS$/];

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

/** Returns null when the pull request may merge, or the reason it waits. */
export function holdReason({ pull, reviews, checks, files, reviewers }) {
  if (pull.state !== "open") return "it is not open";
  if (pull.draft) return "it is a draft";
  if (pull.base?.ref !== "main") return "it does not target main";
  const held = (pull.labels ?? []).map((label) => label.name).filter((name) => EXCLUDED_LABELS.includes(name));
  if (held.length > 0) return `it has the label ${held.join(", ")}`;
  if (pull.mergeable !== true) return "GitHub cannot merge it yet";

  const head = pull.head.sha;
  const latest = new Map();
  for (const review of [...reviews].sort((a, b) => Date.parse(a.submitted_at) - Date.parse(b.submitted_at))) {
    if (!["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(review.state)) continue;
    latest.set(review.user?.login, review);
  }
  const asking = [...latest.values()].filter((review) => review.state === "CHANGES_REQUESTED").map((review) => review.user?.login);
  if (asking.length > 0) return `${asking.join(", ")} asked for changes`;
  const approved = reviews.some((review) => review.state === "APPROVED" && review.commit_id === head && reviewers.includes(review.user?.login));
  if (!approved) return "no listed reviewer approved its head commit";

  const ci = checks
    .filter((run) => run.name === CI_CHECK && run.app?.id === CI_APP_ID && run.head_sha === head)
    .sort((a, b) => b.id - a.id)[0];
  if (ci === undefined) return "the CI check has not run on its head commit";
  if (ci.status !== "completed" || ci.conclusion !== "success") return "the CI check did not pass on its head commit";

  const touched = files.flatMap((file) => [file.filename, file.previous_filename].filter(Boolean));
  const guarded = touched.find((name) => PROTECTED.some((pattern) => pattern.test(name)));
  if (guarded !== undefined) return `it changes ${guarded}, which a person reviews`;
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
    const reason = holdReason({ pull, reviews, checks, files, reviewers });
    if (reason !== null) {
      log(`#${pull.number} waits: ${reason}.`);
      continue;
    }
    try {
      await api.rest("PUT", `/repos/${repository}/pulls/${pull.number}/merge`, { merge_method: "squash", sha: head });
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
