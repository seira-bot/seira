import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { BASE_COMMIT, botDisplayName, buildBotsSvg, buildPeopleSvg, main, publish, readCommits, tally, xmlEscape } from "./contributors-wall.mjs";

const REPO = "seira-bot/seira";
const SHA = "a".repeat(40);
const MAIN_REF = `/repos/${REPO}/git/ref/heads/main`;

const user = (login, id = 1) => ({ login, id, type: "User", avatar_url: `https://avatars.githubusercontent.com/u/${id}?v=4` });
const bot = (login, id = 100) => ({ login, id, type: "Bot", avatar_url: `https://avatars.githubusercontent.com/in/${id}?v=4` });
const commitsOf = (...authors) => authors.map((author) => ({ author }));

function httpError(status) {
  const error = new Error(`HTTP ${status}`);
  error.status = status;
  return error;
}

function fakeApi({ ref = null, currentTree = "tree-old", newTree = "tree-new", failOn } = {}) {
  const calls = [];
  const api = {
    repository: REPO,
    async rest(method, path, body) {
      calls.push({ method, path, body });
      if (failOn && failOn(method, path)) throw httpError(500);
      if (path.includes("/git/ref/heads/")) {
        if (ref === null) throw httpError(404);
        return { object: { sha: ref } };
      }
      if (path.includes("/git/commits/") && method === "GET") return { tree: { sha: currentTree } };
      if (path.endsWith("/git/blobs")) return { sha: `blob-${calls.length}` };
      if (path.endsWith("/git/trees")) return { sha: newTree };
      if (path.endsWith("/git/commits")) return { sha: "commit-new" };
      return {};
    },
  };
  return { api, calls, writes: () => calls.filter((call) => call.method !== "GET") };
}

const pictures = { "people.svg": "a", "bots-light.svg": "b", "bots-dark.svg": "c" };

describe("tally", () => {
  it("counts the people and the Seira bots, and leaves out other bots and null authors", () => {
    const result = tally(
      commitsOf(user("beta"), user("alpha"), user("alpha"), bot("seira-lagus[bot]"), bot("dependabot[bot]"), null, user("Gamma"), user("gamma"), bot("seira-lagus[bot]")),
    );
    expect(result.people.map((each) => [each.login, each.count])).toEqual([["alpha", 2], ["beta", 1], ["Gamma", 1], ["gamma", 1]]);
    expect(result.bots.map((each) => [each.login, each.count])).toEqual([["seira-lagus[bot]", 2]]);
  });

  it("sorts by count from high to low, then by login without case", () => {
    const { people } = tally(commitsOf(user("b"), user("A"), user("c"), user("c"), user("b")));
    expect(people.map((each) => each.login)).toEqual(["b", "c", "A"]);
  });

  it("shows at most 100 people", () => {
    const authors = Array.from({ length: 120 }, (_, index) => user(`user${String(index).padStart(3, "0")}`, index));
    expect(tally(commitsOf(...authors)).people).toHaveLength(100);
  });
});

describe("botDisplayName", () => {
  it("builds a display name", () => {
    expect(botDisplayName("seira-lagus[bot]")).toBe("Lagus");
    expect(botDisplayName("seira-m21[bot]")).toBe("M-21");
  });
});

describe("pictures", () => {
  const entries = [
    { login: "a<b", id: 1, dataUri: "data:image/png;base64,AAA" },
    { login: "c", id: 2, dataUri: "data:image/png;base64,BBB" },
  ];

  it("clips each avatar to a circle from embedded data with no external reference", () => {
    for (const svg of [buildPeopleSvg(entries), buildBotsSvg(entries, "light")]) {
      expect(svg.match(/<image /g)).toHaveLength(2);
      expect(svg.match(/<clipPath id="c\d+"><circle /g)).toHaveLength(2);
      expect(svg).toContain('clip-path="url(#c0)"');
      expect(svg).toContain('clip-path="url(#c1)"');
      expect(svg).toContain("data:image/png;base64,AAA");
      expect(svg).not.toMatch(/https?:\/\/(?!www\.w3\.org)/);
      expect(svg).toContain("<title>a&lt;b</title>");
    }
  });

  it("sizes the people picture to its content", () => {
    expect(buildPeopleSvg(entries)).toContain('width="138" height="64"');
    const many = Array.from({ length: 13 }, (_, index) => ({ login: `u${index}`, id: index, dataUri: "data:image/png;base64,A" }));
    expect(buildPeopleSvg(many)).toContain('width="878" height="138"');
  });

  it("names each bot and sets a text colour for each theme", () => {
    const bots = [{ login: "seira-m21[bot]", id: 3, dataUri: "data:image/png;base64,A" }];
    expect(buildBotsSvg(bots, "light")).toContain('fill="#1f2328">M-21</text>');
    expect(buildBotsSvg(bots, "dark")).toContain('fill="#f0f6fc">M-21</text>');
    expect(buildBotsSvg(bots, "dark")).toContain('text-anchor="middle"');
  });

  it("is deterministic and escapes XML", () => {
    expect(buildPeopleSvg(entries)).toBe(buildPeopleSvg(entries));
    expect(xmlEscape(`<&"'>`)).toBe("&lt;&amp;&quot;&apos;&gt;");
  });
});

describe("readCommits", () => {
  it("uses the same main commit for all pages", async () => {
    const paths = [];
    const api = {
      repository: REPO,
      async rest(_method, path) {
        paths.push(path);
        if (path === MAIN_REF) return { object: { sha: SHA } };
        const page = Number(/&page=(\d+)/.exec(path)[1]);
        return { total_commits: 3, commits: page === 1 ? [{}, {}] : [{}] };
      },
    };
    expect(await readCommits(api)).toHaveLength(3);
    expect(paths).toEqual([
      MAIN_REF,
      `/repos/${REPO}/compare/${BASE_COMMIT}...${SHA}?per_page=100&page=1`,
      `/repos/${REPO}/compare/${BASE_COMMIT}...${SHA}?per_page=100&page=2`,
    ]);
  });

  it("stops when main does not resolve to a commit", async () => {
    const api = { repository: REPO, rest: async () => ({ object: { sha: "main" } }) };
    await expect(readCommits(api)).rejects.toThrow("Cannot identify the main commit.");
  });

  it("fails when the count differs from the total", async () => {
    const api = { repository: REPO, rest: async (_method, path) =>
      path === MAIN_REF ? { object: { sha: SHA } } : { total_commits: 5, commits: path.endsWith("page=1") ? [{}] : [] } };
    await expect(readCommits(api)).rejects.toThrow(/Read 1 commits, but GitHub reports 5/);
  });
});

describe("publish", () => {
  it("makes a parentless commit and creates the branch when it is missing", async () => {
    const { api, writes } = fakeApi();
    expect(await publish(api, pictures)).toBe(true);
    const commit = writes().find((call) => call.path.endsWith("/git/commits"));
    expect(commit.body.parents).toEqual([]);
    expect(commit.body.message).toBe("Update the contributor pictures");
    expect(writes().at(-1)).toMatchObject({ method: "POST", path: `/repos/${REPO}/git/refs`, body: { ref: "refs/heads/assets/contributors" } });
    expect(writes().filter((call) => call.path.endsWith("/git/blobs"))).toHaveLength(3);
    expect(writes().find((call) => call.path.endsWith("/git/trees")).body).not.toHaveProperty("base_tree");
  });

  it("force-updates the branch when it exists and the pictures changed", async () => {
    const { api, writes } = fakeApi({ ref: "old-commit" });
    expect(await publish(api, pictures)).toBe(true);
    expect(writes().at(-1)).toMatchObject({ method: "PATCH", path: `/repos/${REPO}/git/refs/heads/assets/contributors`, body: { sha: "commit-new", force: true } });
  });

  it("makes no commit when the pictures are the same", async () => {
    const { api, writes } = fakeApi({ ref: "old-commit", currentTree: "same", newTree: "same" });
    expect(await publish(api, pictures)).toBe(false);
    expect(writes().some((call) => call.path.endsWith("/git/commits") || call.path.includes("/git/refs"))).toBe(false);
  });

  it("leaves the branch alone when a request fails before the ref update", async () => {
    const { api, writes } = fakeApi({ ref: "old-commit", failOn: (_m, path) => path.endsWith("/git/trees") });
    await expect(publish(api, pictures)).rejects.toThrow(/HTTP 500/);
    expect(writes().some((call) => call.path.includes("/git/refs") || call.path.endsWith("/git/commits"))).toBe(false);
  });
});

describe("main", () => {
  const png = () => new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/png" } });

  function fakeFetch({ avatar = png, commits = [...commitsOf(user("alpha", 7), bot("seira-lagus[bot]", 8))] } = {}) {
    const urls = [];
    const fetchImpl = async (url, init) => {
      urls.push({ url: String(url), method: init?.method ?? "GET" });
      if (String(url).startsWith("https://avatars.githubusercontent.com/")) return avatar();
      if (new URL(url).pathname === MAIN_REF) return Response.json({ object: { sha: SHA } });
      return Response.json({ total_commits: commits.length, commits });
    };
    return { fetchImpl, urls };
  }

  async function run(argv, fetchImpl) {
    const previous = process.exitCode;
    process.exitCode = undefined;
    const quiet = console.log;
    const quietError = console.error;
    console.log = () => {};
    console.error = () => {};
    try {
      await main({ GH_TOKEN: "t", GITHUB_REPOSITORY: REPO }, argv, fetchImpl);
      return process.exitCode;
    } finally {
      console.log = quiet;
      console.error = quietError;
      process.exitCode = previous;
    }
  }

  it("writes the three pictures to the --out folder and writes nothing to GitHub", async () => {
    const folder = mkdtempSync(join(tmpdir(), "wall-"));
    try {
      const { fetchImpl, urls } = fakeFetch();
      expect(await run(["--out", folder], fetchImpl)).toBeUndefined();
      expect(readFileSync(join(folder, "people.svg"), "utf8")).toContain("data:image/png;base64,AQID");
      expect(readFileSync(join(folder, "bots-dark.svg"), "utf8")).toContain(">Lagus</text>");
      expect(urls.filter((each) => each.method !== "GET")).toEqual([]);
      expect(urls.some((each) => each.url === "https://avatars.githubusercontent.com/u/7?v=4&s=128")).toBe(true);
      expect(urls.some((each) => each.url === "https://avatars.githubusercontent.com/in/8?v=4&s=128")).toBe(true);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("exits with 1 and writes nothing when an avatar download fails", async () => {
    const { fetchImpl, urls } = fakeFetch({ avatar: () => new Response("no", { status: 500 }) });
    expect(await run([], fetchImpl)).toBe(1);
    expect(urls.filter((each) => each.method !== "GET")).toEqual([]);
  });

  it("exits with 1 and downloads nothing when an avatar address is on another host", async () => {
    const elsewhere = { login: "alpha", id: 7, type: "User", avatar_url: "https://example.com/u/7" };
    const { fetchImpl, urls } = fakeFetch({ commits: commitsOf(elsewhere) });
    expect(await run(["--out", join(tmpdir(), "wall-unused")], fetchImpl)).toBe(1);
    expect(urls.filter((each) => new URL(each.url).hostname !== "api.github.com")).toEqual([]);
  });

  it("exits with 1 when an avatar is not an image", async () => {
    const { fetchImpl } = fakeFetch({ avatar: () => new Response("x", { headers: { "content-type": "text/html" } }) });
    expect(await run([], fetchImpl)).toBe(1);
  });

  it("exits with 1 when the token is missing", async () => {
    const previous = process.exitCode;
    const quiet = console.error;
    console.error = () => {};
    await main({ GITHUB_REPOSITORY: REPO }, [], async () => Response.json({}));
    console.error = quiet;
    expect(process.exitCode).toBe(1);
    process.exitCode = previous;
  });
});
