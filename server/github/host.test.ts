import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { GITHUB_APP_SLUG, GITHUB_APP_TOOL_NAMES, githubLevelPermissions, type GithubBotPolicy, type GithubRepoLevel } from "../../shared/github-app.ts";
import { flushDecisionLog, readDecisions } from "../decision-log.ts";
import { GITHUB_VISIBILITY_MESSAGE } from "./tools.ts";
import { quoteForReview, GITHUB_FILES_REVIEW_MAX, GITHUB_FILES_TOO_LONG_MESSAGE, GITHUB_FILES_UNREADABLE_MESSAGE, GITHUB_REVIEW_MAX, GITHUB_REVIEW_TOO_LONG_MESSAGE } from "./review.ts";
import { fakeGithubRest } from "../testing/fake-github-rest.ts";
import { GITHUB_RECONNECT_MESSAGE, GITHUB_UNREACHABLE_MESSAGE, GithubBrokerError } from "./broker-client.ts";
import { createGithubHost, GITHUB_ACCESS_CHANGED_MESSAGE, GITHUB_DESTINATION_CHANGED_MESSAGE, GITHUB_INTERNAL_MCP_PATH, githubAccess, type GithubBot, type GithubHostDeps } from "./host.ts";
import { createGithubStore } from "./store.ts";
import type { GithubToolResult } from "./tools.ts";

const TOKEN = "ghs_fake_installation_token_2";
const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) { await flushDecisionLog(dir); rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  vi.restoreAllMocks();
});

const policy = (level: GithubRepoLevel, over: Partial<GithubBotPolicy> = {}): GithubBotPolicy => ({
  repos: [{ installationId: 1, repositoryId: 10, fullName: "acme/web", level }], askBeforeBigChanges: false, ownBranchesOnly: true, ...over,
});

function fixture(options: { repoPrivate?: boolean | "unknown"; policy?: GithubBotPolicy | null; flag?: boolean; bot?: GithubBot | null; mint?: GithubHostDeps["broker"]["mintToken"]; ask?: GithubHostDeps["ask"]; wrap?: (fetcher: typeof fetch) => typeof fetch; repoId?: number } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "seira-github-host-")); dirs.push(dataDir);
  const store = createGithubStore(dataDir);
  store.write({
    version: 1, ownerLabel: "Rama",
    accounts: [{ installationId: 1, login: "acme", type: "Organization", repositorySelection: "all", suspended: false, repositories: [{ id: 10, name: "web", fullName: "acme/web", private: true, defaultBranch: "main" }] }],
    pending: [], bots: options.policy === null ? {} : { b1: options.policy ?? policy("write") },
  });
  const rest = fakeGithubRest("acme/web", { files: { "README.md": "hello" }, ...(options.repoPrivate === "unknown" ? {} : { repoPrivate: options.repoPrivate ?? true }), ...(options.repoId === undefined ? {} : { repoId: options.repoId }) });
  const mint = vi.fn(options.mint ?? (async () => ({ token: TOKEN, expiresAt: Date.now() + 3_600_000 })));
  const marked: string[] = [];
  const ask = vi.fn(options.ask ?? (async () => ({ ok: true as const, approved: true })));
  const bot: GithubBot | null = options.bot === undefined ? { id: "b1", name: "Ada" } : options.bot;
  const host = createGithubHost({ store, broker: { mintToken: mint }, dataDir, cfg: () => ({ features: {} }), bot: () => bot, ask, markOutside: (thread) => { marked.push(thread); }, env: { SEIRA_GITHUB_APP: options.flag === false ? "0" : "1" }, fetch: options.wrap ? options.wrap(rest.fetch) : rest.fetch });
  const call = (name: string, args: Record<string, unknown> = {}) => host.handle({ method: "tools/call", params: { name, arguments: args } }, { botId: "b1", threadId: "t1" }, () => {}) as Promise<GithubToolResult>;
  return { host, call, mint, ask, rest, dataDir, marked, bot: bot ?? { id: "b1", name: "Ada" } };
}
const names = async (host: ReturnType<typeof fixture>["host"]) => ((await host.handle({ method: "tools/list" }, { botId: "b1", threadId: "t1" }, () => {})) as { tools: Array<{ name: string }> }).tools.map((tool) => tool.name);

describe("the flag and the mount (AC-02)", () => {
  it("offers no server, no tools and no prompt while the flag is off", async () => {
    const off = fixture({ flag: false });
    expect(off.host.integration(off.bot, () => "cap", "http://127.0.0.1:1")).toBeNull();
    expect(off.host.prompt(off.bot)).toBe("");
    expect(off.host.toolListing()).toBeNull();
    expect(await names(off.host)).toEqual([]);
    expect((await off.call("GITHUB_APP_GET_FILE", { repo: "acme/web", path: "README.md" })).isError).toBe(true);
    expect(off.mint).not.toHaveBeenCalled();
    expect(off.rest.requests).toEqual([]);
  });

  it("offers nothing to a bot without a GitHub policy", async () => {
    const none = fixture({ policy: null });
    expect(none.host.integration(none.bot, () => "cap", "http://127.0.0.1:1")).toBeNull();
    expect(none.host.prompt(none.bot)).toBe("");
    expect(await names(none.host)).toEqual([]);
  });

  it("mounts the proxy with a turn capability and a short prompt, and keeps the secret out", () => {
    const on = fixture({ policy: policy("pull_requests") });
    const mount = on.host.integration(on.bot, () => "cap", "http://127.0.0.1:1")!;
    expect(mount.args.at(-1)).toBe("github");
    expect(mount.env.SEIRA_MCP_TOKEN_GITHUB).toBe("cap");
    expect(on.host.prompt(on.bot)).toContain("GITHUB_APP_");
    expect(on.host.prompt(on.bot)).toContain("seira/b1/");
    expect(fixture({ policy: policy("write", { ownBranchesOnly: false }) }).host.prompt({ id: "b1", name: "Ada" })).not.toContain("seira/b1/");
    expect(GITHUB_INTERNAL_MCP_PATH).toBe("/api/internal/github/mcp");
    expect(on.host.toolListing()).toHaveProperty(GITHUB_APP_SLUG);
  });

  it("names the tools, the granted repositories with their levels, and forbids Composio and a token (AC-03)", () => {
    const on = fixture({ policy: policy("pull_requests") });
    const text = on.host.prompt(on.bot);
    expect(text).toContain("GITHUB_APP_*");
    expect(text).toContain("acme/web (pull requests)");
    expect(text).toContain("Do not use Composio for GitHub");
    expect(text).toContain("never ask the person for a token");
  });

  it("lists only the tools the level reaches, and none a bot's grants leave out", async () => {
    expect(await names(fixture({ policy: policy("read") }).host)).toEqual(GITHUB_APP_TOOL_NAMES.filter((name) => /LIST|GET|SEARCH/u.test(name)));
    expect(await names(fixture({ policy: policy("pull_requests") }).host)).not.toContain("GITHUB_APP_MERGE_PULL");
    expect(await names(fixture({ policy: policy("write") }).host)).toEqual([...GITHUB_APP_TOOL_NAMES]);
    expect(githubAccess({ id: "b1", name: "Ada", connectorTools: { gmail: { tools: "*" } } }, "GITHUB_APP_GET_FILE").ok).toBe(false);
    expect(await names(fixture({ bot: { id: "b1", name: "Ada", composio: false } }).host)).toEqual([]);
  });
});

describe("what a call may do", () => {
  it("refuses a repository that is not granted, with no token and no GitHub request (AC-09)", async () => {
    const { call, mint, rest } = fixture();
    const answer = await call("GITHUB_APP_GET_FILE", { repo: "acme/secret", path: "README.md" });
    expect(answer).toEqual({ content: [{ type: "text", text: "Rama has not given this bot access to acme/secret." }], isError: true });
    expect(mint).not.toHaveBeenCalled();
    expect(rest.requests).toEqual([]);
  });

  it("refuses a bot that was removed, before anything runs", async () => {
    const { call, mint } = fixture({ bot: null });
    expect(await call("GITHUB_APP_GET_FILE", { repo: "acme/web", path: "README.md" })).toMatchObject({ isError: true });
    expect(mint).not.toHaveBeenCalled();
  });

  it("refuses every write tool at the read level (AC-10)", async () => {
    const { call, mint, rest } = fixture({ policy: policy("read") });
    const args: Record<string, Record<string, unknown>> = {
      GITHUB_APP_CREATE_COMMENT: { number: 1, body: "x" }, GITHUB_APP_CREATE_ISSUE: { title: "x" }, GITHUB_APP_CREATE_BRANCH: { branch: "seira/b1/x" },
      GITHUB_APP_COMMIT_FILES: { branch: "seira/b1/x", message: "m", files: [{ path: "a", content: "1" }] }, GITHUB_APP_CREATE_PULL: { title: "x", branch: "seira/b1/x" },
      GITHUB_APP_MERGE_PULL: { number: 1 }, GITHUB_APP_CLOSE_ISSUE_OR_PULL: { number: 1 }, GITHUB_APP_DELETE_BRANCH: { branch: "seira/b1/x" },
    };
    for (const [name, rest_] of Object.entries(args)) expect((await call(name, { repo: "acme/web", ...rest_ })).isError, name).toBe(true);
    expect(mint).not.toHaveBeenCalled();
    expect(rest.requests).toEqual([]);
  });

  it("lets pull requests commit to the bot's own branch and refuses main and a merge (AC-11)", async () => {
    const { call, rest } = fixture({ policy: policy("pull_requests") });
    const files = [{ path: "a.txt", content: "A" }];
    expect((await call("GITHUB_APP_COMMIT_FILES", { repo: "acme/web", branch: "seira/b1/x", message: "m", files })).isError).toBeUndefined();
    expect(rest.branches.has("seira/b1/x")).toBe(true);
    const sent = rest.requests.length;
    expect((await call("GITHUB_APP_COMMIT_FILES", { repo: "acme/web", branch: "main", message: "m", files })).isError).toBe(true);
    expect((await call("GITHUB_APP_COMMIT_FILES", { repo: "acme/web", branch: "seira/other/x", message: "m", files })).isError).toBe(true);
    expect((await call("GITHUB_APP_MERGE_PULL", { repo: "acme/web", number: 3 })).isError).toBe(true);
    expect(rest.requests).toHaveLength(sent);
  });

  it("never deletes the main branch, even where the policy would allow it", async () => {
    const { call, rest } = fixture({ policy: policy("write", { ownBranchesOnly: false }) });
    expect((await call("GITHUB_APP_DELETE_BRANCH", { repo: "acme/web", branch: "main" })).isError).toBe(true);
    expect(rest.requests).toEqual([]);
  });

  it("lists the granted repositories with their levels, without GitHub", async () => {
    const { call, rest, mint } = fixture({ policy: policy("pull_requests") });
    const answer = await call("GITHUB_APP_LIST_REPOS");
    expect(JSON.parse(answer.content[0]!.text)).toEqual({ repos: [{ repo: "acme/web", level: "pull_requests", defaultBranch: "main" }] });
    expect(rest.requests).toEqual([]);
    expect(mint).not.toHaveBeenCalled();
  });

  it("matches the repository without regard to case", async () => {
    const { call } = fixture();
    expect((await call("GITHUB_APP_GET_FILE", { repo: "ACME/Web", path: "README.md" })).isError).toBeUndefined();
  });
});

describe("a big change waits on the card (AC-12)", () => {
  it("opens the hold card for a merge and runs only after the owner allows", async () => {
    const { call, ask, rest } = fixture({ policy: policy("write", { askBeforeBigChanges: true }) });
    const answer = await call("GITHUB_APP_MERGE_PULL", { repo: "acme/web", number: 3 });
    expect(answer.isError).toBeUndefined();
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask.mock.calls[0]![0]).toMatchObject({ botId: "b1", threadId: "t1", tool: "GITHUB_APP_MERGE_PULL", arguments: { repo: "acme/web", number: 3 } });
    expect(rest.requests.some((request) => request.method === "PUT")).toBe(true);
  });

  it("does nothing when the owner declines or nobody answers", async () => {
    const { call, rest, mint } = fixture({ policy: policy("write", { askBeforeBigChanges: true }), ask: async () => ({ ok: false, text: "Seira did not send this: the user declined." }) });
    expect(await call("GITHUB_APP_CLOSE_ISSUE_OR_PULL", { repo: "acme/web", number: 1 })).toMatchObject({ isError: true });
    expect(mint).not.toHaveBeenCalled();
    expect(rest.requests).toEqual([]);
  });

  it("asks for nothing when the owner turned the question off, and for no small change", async () => {
    const { call, ask } = fixture({ policy: policy("write", { askBeforeBigChanges: false }) });
    await call("GITHUB_APP_MERGE_PULL", { repo: "acme/web", number: 3 });
    expect(ask).not.toHaveBeenCalled();
    const small = fixture({ policy: policy("write", { askBeforeBigChanges: true }) });
    await small.call("GITHUB_APP_CREATE_COMMENT", { repo: "acme/web", number: 1, body: "x" });
    expect(small.ask).not.toHaveBeenCalled();
  });

  it("answers for a bot the owner narrowed while the card waited", async () => {
    let bot: GithubBot = { id: "b1", name: "Ada" };
    const base = fixture({ policy: policy("write", { askBeforeBigChanges: true }) });
    const host = createGithubHost({ store: createGithubStore(base.dataDir), broker: { mintToken: base.mint }, dataDir: base.dataDir, cfg: () => ({ features: {} }), bot: () => bot, env: { SEIRA_GITHUB_APP: "1" }, fetch: base.rest.fetch,
      markOutside: () => {}, ask: async () => { bot = { id: "b1", name: "Ada", composio: false }; return { ok: true, approved: true }; } });
    const answer = await host.handle({ method: "tools/call", params: { name: "GITHUB_APP_MERGE_PULL", arguments: { repo: "acme/web", number: 3 } } }, { botId: "b1", threadId: "t1" }, () => {}) as GithubToolResult;
    expect(answer.isError).toBe(true);
    expect(base.rest.requests).toEqual([]);
  });
});

describe("access that changes while a call waits", () => {
  const writes = (rest: ReturnType<typeof fixture>["rest"]) => rest.requests.filter((request) => request.method !== "GET");

  function changing(change: (store: ReturnType<typeof createGithubStore>) => void, options: Parameters<typeof fixture>[0] = {}) {
    const base = fixture(options);
    const store = createGithubStore(base.dataDir);
    const mint = vi.fn(async () => { change(store); return { token: TOKEN, expiresAt: Date.now() + 3_600_000 }; });
    const host = createGithubHost({ store, broker: { mintToken: mint }, dataDir: base.dataDir, cfg: () => ({ features: {} }), bot: () => base.bot, ask: base.ask, markOutside: () => {}, env: { SEIRA_GITHUB_APP: "1" }, fetch: base.rest.fetch });
    const call = (name: string, args: Record<string, unknown>) => host.handle({ method: "tools/call", params: { name, arguments: args } }, { botId: "b1", threadId: "t1" }, () => {}) as Promise<GithubToolResult>;
    return { ...base, store, mint, call };
  }

  it("sends nothing when the owner lowers the level while the token is made", async () => {
    const { call, rest, mint } = changing((store) => store.update((data) => { data.bots.b1 = policy("read"); }));
    const answer = await call("GITHUB_APP_CREATE_ISSUE", { repo: "acme/web", title: "T" });
    expect(answer).toMatchObject({ isError: true });
    expect(answer.content[0]!.text).toContain("has not allowed this bot");
    expect(mint).toHaveBeenCalledTimes(1);
    expect(rest.requests).toEqual([]);
  });

  it("sends nothing when the owner raises the level while the token is made, because the token was made for the old one", async () => {
    const { call, rest } = changing((store) => store.update((data) => { data.bots.b1 = policy("write", { ownBranchesOnly: false }); }), { policy: policy("pull_requests") });
    expect(await call("GITHUB_APP_CREATE_ISSUE", { repo: "acme/web", title: "T" })).toEqual({ content: [{ type: "text", text: GITHUB_ACCESS_CHANGED_MESSAGE }], isError: true });
    expect(rest.requests).toEqual([]);
  });

  it("sends nothing when the account or the repository leaves while the token is made", async () => {
    for (const change of [
      (store: ReturnType<typeof createGithubStore>) => store.update((data) => { data.accounts = []; }),
      (store: ReturnType<typeof createGithubStore>) => store.update((data) => { data.accounts[0]!.repositories = []; }),
      (store: ReturnType<typeof createGithubStore>) => store.update((data) => { data.accounts[0]!.installationId = 2; data.bots.b1!.repos[0]!.installationId = 2; }),
    ]) {
      const { call, rest } = changing(change);
      expect((await call("GITHUB_APP_CREATE_COMMENT", { repo: "acme/web", number: 1, body: "hi" })).isError).toBe(true);
      expect(rest.requests).toEqual([]);
    }
  });

  it("does not merge without the card when the owner turns the question on while the token is made", async () => {
    const { call, rest, ask } = changing((store) => store.update((data) => { data.bots.b1!.askBeforeBigChanges = true; }));
    expect(await call("GITHUB_APP_MERGE_PULL", { repo: "acme/web", number: 3 })).toEqual({ content: [{ type: "text", text: GITHUB_ACCESS_CHANGED_MESSAGE }], isError: true });
    expect(ask).not.toHaveBeenCalled();
    expect(writes(rest)).toEqual([]);
  });

  it("does not merge after the card when the owner removed the repository while the card waited", async () => {
    let store: ReturnType<typeof createGithubStore> | undefined;
    const base = fixture({ policy: policy("write", { askBeforeBigChanges: true }), ask: async () => { store!.update((data) => { data.bots.b1!.repos = []; }); return { ok: true, approved: true }; } });
    store = createGithubStore(base.dataDir);
    expect((await base.call("GITHUB_APP_MERGE_PULL", { repo: "acme/web", number: 3 })).isError).toBe(true);
    expect(base.mint).not.toHaveBeenCalled();
    expect(base.rest.requests).toEqual([]);
  });

  it("stops a commit before its first change when access goes away after GitHub was read", async () => {
    const base = fixture({ policy: policy("write") });
    const store = createGithubStore(base.dataDir);
    const fetchThenRevoke = (async (input: string | URL | Request, init?: RequestInit) => {
      const response = await base.rest.fetch(input, init);
      store.update((data) => { delete data.bots.b1; });
      return response;
    }) as typeof fetch;
    const host = createGithubHost({ store, broker: { mintToken: base.mint }, dataDir: base.dataDir, cfg: () => ({ features: {} }), bot: () => base.bot, ask: base.ask, markOutside: () => {}, env: { SEIRA_GITHUB_APP: "1" }, fetch: fetchThenRevoke });
    const answer = await host.handle({ method: "tools/call", params: { name: "GITHUB_APP_COMMIT_FILES", arguments: { repo: "acme/web", branch: "seira/b1/x", message: "m", files: [{ path: "a.txt", content: "A" }] } } }, { botId: "b1", threadId: "t1" }, () => {}) as GithubToolResult;
    expect(answer.isError).toBe(true);
    expect(answer.content[0]!.text).toContain("has not given this bot access");
    expect(base.rest.requests.length).toBeGreaterThan(0);
    expect(writes(base.rest)).toEqual([]);
  });

  it("sends nothing when the bot loses GitHub or the flag goes off while the token is made", async () => {
    let bot: GithubBot = { id: "b1", name: "Ada" };
    const env: NodeJS.ProcessEnv = { SEIRA_GITHUB_APP: "1" };
    for (const change of [() => { bot = { id: "b1", name: "Ada", composio: false }; }, () => { env.SEIRA_GITHUB_APP = "0"; }]) {
      bot = { id: "b1", name: "Ada" };
      env.SEIRA_GITHUB_APP = "1";
      const base = fixture();
      const host = createGithubHost({ store: createGithubStore(base.dataDir), broker: { mintToken: async () => { change(); return { token: TOKEN, expiresAt: Date.now() + 3_600_000 }; } }, dataDir: base.dataDir, cfg: () => ({ features: {} }), bot: () => bot, ask: base.ask, markOutside: () => {}, env, fetch: base.rest.fetch });
      expect((await host.handle({ method: "tools/call", params: { name: "GITHUB_APP_CREATE_ISSUE", arguments: { repo: "acme/web", title: "T" } } }, { botId: "b1", threadId: "t1" }, () => {}) as GithubToolResult).isError).toBe(true);
      expect(base.rest.requests).toEqual([]);
    }
  });

  it("sends nothing when the conversation stops while the token is made", async () => {
    let live = true;
    const base = fixture();
    const host = createGithubHost({ store: createGithubStore(base.dataDir), broker: { mintToken: async () => { live = false; return { token: TOKEN, expiresAt: Date.now() + 3_600_000 }; } }, dataDir: base.dataDir, cfg: () => ({ features: {} }), bot: () => base.bot, ask: base.ask, markOutside: () => {}, env: { SEIRA_GITHUB_APP: "1" }, fetch: base.rest.fetch });
    const stopped = new Error("stopped");
    await expect(host.handle({ method: "tools/call", params: { name: "GITHUB_APP_CREATE_ISSUE", arguments: { repo: "acme/web", title: "T" } } }, { botId: "b1", threadId: "t1" }, () => { if (!live) throw stopped; })).rejects.toBe(stopped);
    expect(base.rest.requests).toEqual([]);
  });

  it("runs when nothing changed", async () => {
    const { call, rest } = changing(() => {});
    expect((await call("GITHUB_APP_CREATE_ISSUE", { repo: "acme/web", title: "T" })).isError).toBeUndefined();
    expect(writes(rest)).toHaveLength(1);
  });
});

describe("the token", () => {
  it("is asked for one repository and the permissions of the bot's level (AC-13)", async () => {
    for (const level of ["read", "pull_requests", "write"] as const) {
      const { call, mint } = fixture({ policy: policy(level) });
      await call("GITHUB_APP_GET_FILE", { repo: "acme/web", path: "README.md" });
      expect(mint).toHaveBeenCalledWith(1, 10, level);
      expect(githubLevelPermissions(level)).toBeDefined();
    }
  });

  it("is sent to GitHub as a bearer and nowhere else, and never shows in a result, a log line or the decision log (AC-14)", async () => {
    const lines: string[] = [];
    for (const method of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, method).mockImplementation((...parts: unknown[]) => { lines.push(parts.map(String).join(" ")); });
    const { call, rest, dataDir } = fixture({ policy: policy("write") });
    const results: GithubToolResult[] = [];
    results.push(await call("GITHUB_APP_GET_FILE", { repo: "acme/web", path: "README.md" }));
    results.push(await call("GITHUB_APP_LIST_ISSUES", { repo: "acme/web" }));
    results.push(await call("GITHUB_APP_CREATE_COMMENT", { repo: "acme/web", number: 1, body: "hi" }));
    results.push(await call("GITHUB_APP_GET_FILE", { repo: "acme/web", path: "missing.txt" }));
    results.push(await call("GITHUB_APP_GET_FILE", { repo: "acme/other", path: "x" }));
    rest.failWith(403);
    results.push(await call("GITHUB_APP_GET_ISSUE", { repo: "acme/web", number: 1 }));
    expect(rest.requests.every((request) => request.authorization === `Bearer ${TOKEN}`)).toBe(true);
    expect(JSON.stringify(results)).not.toContain(TOKEN);
    expect(lines.join("\n")).not.toContain(TOKEN);
    await flushDecisionLog(dataDir);
    const rows = readDecisions(dataDir, 100);
    expect(rows.length).toBeGreaterThan(0);
    expect(JSON.stringify(rows)).not.toContain(TOKEN);
  });

  it("is cut out of a result even when GitHub's own text carries it", async () => {
    const base = fixture();
    const leaky = fakeGithubRest("acme/web", { files: { "notes.txt": `copied ${TOKEN} here` } });
    const host = createGithubHost({ store: createGithubStore(base.dataDir), broker: { mintToken: base.mint }, dataDir: base.dataDir, cfg: () => ({ features: {} }), bot: () => base.bot, env: { SEIRA_GITHUB_APP: "1" }, fetch: leaky.fetch, ask: base.ask, markOutside: () => {} });
    const answer = await host.handle({ method: "tools/call", params: { name: "GITHUB_APP_GET_FILE", arguments: { repo: "acme/web", path: "notes.txt" } } }, { botId: "b1", threadId: "t1" }, () => {}) as GithubToolResult;
    expect(answer.content[0]!.text).not.toContain(TOKEN);
    expect(answer.content[0]!.text).toContain("[removed]");
  });
});

describe("a broker that refuses or cannot be reached (AC-15)", () => {
  it.each([
    ["reconnect", GITHUB_RECONNECT_MESSAGE],
    ["gone", GITHUB_RECONNECT_MESSAGE],
    ["unreachable", GITHUB_UNREACHABLE_MESSAGE],
  ] as const)("%s becomes a short message", async (kind, text) => {
    const { call, rest } = fixture({ mint: async () => { throw new GithubBrokerError(kind); } });
    expect(await call("GITHUB_APP_GET_FILE", { repo: "acme/web", path: "README.md" })).toEqual({ content: [{ type: "text", text }], isError: true });
    expect(rest.requests).toEqual([]);
  });

  it("hides an error it does not know behind the unreachable message", async () => {
    const { call } = fixture({ mint: async () => { throw new Error(`internal ${TOKEN} detail`); } });
    expect((await call("GITHUB_APP_GET_FILE", { repo: "acme/web", path: "README.md" })).content[0]!.text).toBe(GITHUB_UNREACHABLE_MESSAGE);
  });
});

describe("the decision log", () => {
  it("records an allowed call and a denied one without arguments", async () => {
    const { call, dataDir } = fixture({ policy: policy("read") });
    await call("GITHUB_APP_GET_FILE", { repo: "acme/web", path: "README.md" });
    await call("GITHUB_APP_CREATE_ISSUE", { repo: "acme/web", title: "secret title" });
    await flushDecisionLog(dataDir);
    const rows = readDecisions(dataDir, 10);
    expect(rows.map((row) => `${row.tool}:${row.decision}`).sort()).toEqual(["GITHUB_APP_CREATE_ISSUE:auto-denied", "GITHUB_APP_GET_FILE:auto-approved"]);
    expect(JSON.stringify(rows)).not.toContain("secret title");
  });
});

describe("text from GitHub is outside work", () => {
  it("marks the conversation for every read of GitHub text, even when the read fails", async () => {
    const reads: Array<[string, Record<string, unknown>]> = [
      ["GITHUB_APP_GET_FILE", { path: "README.md" }], ["GITHUB_APP_SEARCH_CODE", { query: "x" }], ["GITHUB_APP_LIST_ISSUES", {}],
      ["GITHUB_APP_GET_ISSUE", { number: 1 }], ["GITHUB_APP_LIST_PULLS", {}], ["GITHUB_APP_GET_PULL", { number: 3 }],
    ];
    for (const [name, rest_] of reads) {
      const { call, marked, rest } = fixture({ policy: policy("read") });
      await call(name, { repo: "acme/web", ...rest_ });
      expect(marked, name).toEqual(["t1"]);
      const failing = fixture({ policy: policy("read") });
      failing.rest.failWith(502);
      expect((await failing.call(name, { repo: "acme/web", ...rest_ })).isError, name).toBe(true);
      expect(failing.marked, name).toEqual(["t1"]);
      expect(rest.requests.length).toBeGreaterThan(0);
    }
  });

  it("marks nothing for the list of granted repositories or a refused call", async () => {
    const { call, marked } = fixture();
    await call("GITHUB_APP_LIST_REPOS");
    await call("GITHUB_APP_GET_FILE", { repo: "acme/secret", path: "README.md" });
    expect(marked).toEqual([]);
  });
});

describe("upstream pull request handoff", () => {
  const parent = { id: 20, name: "web", full_name: "upstream/web", owner: { login: "upstream" }, private: false, visibility: "public", default_branch: "trunk" };
  const fork = { id: 10, name: "web", full_name: "acme/web", owner: { login: "acme" }, private: false, visibility: "public", fork: true, parent };
  const args = { repo: "acme/web", branch: "seira/b1/change", title: "A title", body: "A body", upstream: true };

  function handoff(options: Parameters<typeof fixture>[0] = {}, metadata: unknown = fork, change?: (store: ReturnType<typeof createGithubStore>, read: number) => void, headRef = "refs/heads/seira/b1/change") {
    const base = fixture(options);
    const store = createGithubStore(base.dataDir);
    const requests: Array<{ url: string; method: string | undefined; redirect: RequestInit['redirect'] }> = [];
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(input), method: init?.method, redirect: init?.redirect });
      change?.(store, requests.length);
      if (requests.length === 1) return metadata instanceof Response ? metadata : Response.json(metadata);
      return Response.json({ ref: headRef, object: { sha: "a".repeat(40) } });
    }) as typeof globalThis.fetch;
    const host = createGithubHost({ store, broker: { mintToken: base.mint }, dataDir: base.dataDir, cfg: () => ({ features: {} }), bot: () => base.bot, ask: base.ask, markOutside: () => {}, env: { SEIRA_GITHUB_APP: "1" }, fetch });
    const call = (over: Record<string, unknown> = {}, assertActive = () => {}) => host.handle({ method: "tools/call", params: { name: "GITHUB_APP_CREATE_PULL", arguments: { ...args, ...over } } }, { botId: "b1", threadId: "t1" }, assertActive) as Promise<GithubToolResult>;
    return { call, requests, mint: base.mint };
  }

  it("returns a human-only link and uses only the grant for API reads", async () => {
    const { call, requests, mint } = handoff({ policy: policy("pull_requests") });
    const answer = await call();
    expect(answer.isError).toBeUndefined();
    expect(JSON.parse(answer.content[0]!.text)).toMatchObject({ created: false, url: "https://github.com/upstream/web/compare/trunk...acme:seira%2Fb1%2Fchange?expand=1" });
    expect(answer.content[0]!.text).not.toContain("A title");
    expect(answer.content[0]!.text).not.toContain("A body");
    expect(mint).toHaveBeenCalledExactlyOnceWith(1, 10, "pull_requests");
    expect(requests).toEqual([
      { url: "https://api.github.com/repos/acme/web", method: "GET", redirect: "error" },
      { url: "https://api.github.com/repos/acme/web/git/ref/heads/seira/b1/change", method: "GET", redirect: "error" },
    ]);
  });

  it("uses a supplied base instead of the parent default", async () => {
    const answer = await handoff().call({ base: "release/next" });
    expect(JSON.parse(answer.content[0]!.text).url).toBe("https://github.com/upstream/web/compare/release%2Fnext...acme:seira%2Fb1%2Fchange?expand=1");
  });

  it.each([
    { ...fork, fork: false },
    { ...fork, id: 11 },
    { ...fork, full_name: "acme/other" },
    { ...fork, private: true },
    { ...fork, visibility: undefined },
    { ...fork, parent: undefined },
    { ...fork, parent: { ...parent, visibility: "internal" } },
    { ...fork, parent: { ...parent, id: 10 } },
    { ...fork, parent: { ...parent, full_name: "other/web" } },
    { ...fork, parent: { ...parent, name: "renamed", full_name: "upstream/renamed" } },
    { ...fork, parent: { ...parent, default_branch: "bad..name" } },
  ])("refuses invalid or ambiguous fork metadata %#", async (metadata) => {
    const { call, requests } = handoff({}, metadata);
    expect((await call()).isError).toBe(true);
    expect(requests).toHaveLength(1);
  });

  it.each(["bad..name", "refs/heads/main", "main%2Fother", "abc1234", ".hidden", "a.lock/b"])("refuses an ambiguous base %s", async (base) => {
    expect((await handoff().call({ base })).isError).toBe(true);
  });

  it("requires the tool, repository level and authorized head branch before minting", async () => {
    for (const [options, over] of [
      [{ policy: policy("read") }, {}],
      [{ bot: { id: "b1", name: "Ada", composio: false } }, {}],
      [{ bot: { id: "b1", name: "Ada", connectorTools: { [GITHUB_APP_SLUG]: { tools: ["GITHUB_APP_GET_FILE"] as string[] } } } }, {}],
      [{ policy: policy("pull_requests") }, { branch: "other/change" }],
      [{ policy: policy("pull_requests", { ownBranchesOnly: false }) }, { branch: "main" }],
    ] as const) {
      const { call, mint, requests } = handoff(options);
      expect((await call(over)).isError).toBe(true);
      expect(mint).not.toHaveBeenCalled();
      expect(requests).toEqual([]);
    }
  });

  it("refuses a destination override or an ambiguous head branch", async () => {
    const { call, requests } = handoff();
    expect((await call({ upstreamRepo: "other/web" })).isError).toBe(true);
    expect((await call({ branch: "seira/b1/change%2Fother" })).isError).toBe(true);
    expect(requests).toEqual([]);
  });

  it("does not return a link after grant revocation while GitHub is read", async () => {
    const { call, requests } = handoff({}, fork, (store) => store.update((data) => { delete data.bots.b1; }));
    expect((await call()).isError).toBe(true);
    expect(requests).toHaveLength(1);
  });

  it("checks access again after the head branch read", async () => {
    const { call, requests } = handoff({}, fork, (store, read) => {
      if (read === 2) store.update((data) => { data.bots.b1!.ownBranchesOnly = false; });
    });
    expect((await call()).isError).toBe(true);
    expect(requests).toHaveLength(2);
  });

  it("does not return a link when the turn stops during metadata retrieval", async () => {
    let active = true;
    const stopped = new Error("stopped");
    const { call, requests } = handoff({}, fork, () => { active = false; });
    await expect(call({}, () => { if (!active) throw stopped; })).rejects.toBe(stopped);
    expect(requests).toHaveLength(1);
  });

  it("refuses redirects and a different head ref", async () => {
    const redirected = handoff({}, new Response(null, { status: 301 }));
    expect((await redirected.call()).isError).toBe(true);
    expect(redirected.requests).toHaveLength(1);
    const wrongHead = handoff({}, fork, undefined, "refs/heads/other");
    expect((await wrongHead.call()).isError).toBe(true);
    expect(wrongHead.requests).toHaveLength(2);
  });

  it("keeps same-repository pull requests unchanged", async () => {
    const { call, rest } = fixture({ policy: policy("pull_requests") });
    expect((await call("GITHUB_APP_CREATE_PULL", { ...args, branch: "other/change", upstream: false })).isError).toBeUndefined();
    expect(rest.requests).toHaveLength(3);
    expect(rest.requests[0]).toMatchObject({ method: "GET", path: "/repos/acme/web" });
    expect(rest.requests[1]).toMatchObject({ method: "GET", path: "/repos/acme/web" });
    expect(rest.requests[2]).toMatchObject({ method: "POST", path: "/repos/acme/web/pulls", body: { title: "A title", head: "other/change", base: "main", body: "A body" } });
  });
});

describe("a text for GitHub needs the grant, a known visibility and, in a public repository, the owner's approval", () => {
  const WRITES: Array<[string, Record<string, unknown>]> = [
    ["GITHUB_APP_CREATE_COMMENT", { repo: "acme/web", number: 1, body: "hi" }],
    ["GITHUB_APP_CREATE_ISSUE", { repo: "acme/web", title: "T", body: "B" }],
    ["GITHUB_APP_CREATE_PULL", { repo: "acme/web", title: "T", branch: "seira/b1/x" }],
    ["GITHUB_APP_MERGE_PULL", { repo: "acme/web", number: 3, message: "M" }],
    ["GITHUB_APP_COMMIT_FILES", { repo: "acme/web", branch: "seira/b1/x", message: "m", files: [{ path: "a.txt", content: "A" }] }],
  ];
  const COMMENT = { repo: "acme/web", number: 1, body: "SMTP_PASS=DummyPass9x at 192.168.213.7 in /home/alex/x, public 198.51.100.7" };
  const COMMENT_MASKED = "SMTP_PASS=«redacted 11 chars» at «private address» in ~/x, public 198.51.100.7";
  const posts = (rest: ReturnType<typeof fixture>["rest"]) => rest.requests.filter((request) => request.method === "POST" && request.path.endsWith("/issues/1/comments"));
  const handleWith = (base: ReturnType<typeof fixture>, assertActive: () => void, args: Record<string, unknown> = COMMENT) =>
    base.host.handle({ method: "tools/call", params: { name: "GITHUB_APP_CREATE_COMMENT", arguments: args } }, { botId: "b1", threadId: "t1" }, assertActive) as Promise<GithubToolResult>;

  it.each(WRITES)("%s with no grant sends no lookup, no write and no question", async (name, args) => {
    for (const bots of ["no policy", "read only"] as const) {
      const { call, rest, mint, ask } = fixture({ policy: bots === "no policy" ? null : policy("read"), repoPrivate: false });
      expect((await call(name, args)).isError, bots).toBe(true);
      expect(rest.requests, bots).toEqual([]);
      expect(mint).not.toHaveBeenCalled();
      expect(ask).not.toHaveBeenCalled();
    }
  });

  it("a repository that is not granted gets no lookup and no question", async () => {
    const { call, rest, ask } = fixture({ policy: policy("write"), repoPrivate: false });
    expect((await call("GITHUB_APP_CREATE_COMMENT", { repo: "acme/other", number: 1, body: "hi" })).isError).toBe(true);
    expect(rest.requests).toEqual([]);
    expect(ask).not.toHaveBeenCalled();
  });

  it.each(WRITES)("%s in a repository of unknown visibility writes nothing and asks nothing", async (name, args) => {
    const { call, rest, ask } = fixture({ policy: policy("write"), repoPrivate: "unknown" });
    const result = await call(name, args);
    expect(result).toEqual({ content: [{ type: "text", text: GITHUB_VISIBILITY_MESSAGE }], isError: true });
    expect(rest.requests).toHaveLength(1);
    expect(rest.requests[0]).toMatchObject({ method: "GET", path: "/repos/acme/web" });
    expect(ask).not.toHaveBeenCalled();
  });

  it("in a public repository asks once with the final masked text and sends exactly those bytes", async () => {
    const { call, rest, ask } = fixture({ policy: policy("write"), repoPrivate: false });
    expect((await call("GITHUB_APP_CREATE_COMMENT", COMMENT)).isError).toBeUndefined();
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask.mock.calls[0]![0]).toMatchObject({ tool: "GITHUB_APP_CREATE_COMMENT", arguments: { repo: "acme/web", number: 1, body: COMMENT_MASKED } });
    expect(rest.requests.map((request) => request.method)).toEqual(["GET", "GET", "POST"]);
    expect(posts(rest)[0]!.body).toEqual({ body: COMMENT_MASKED });
  });

  it("in a public repository asks even when the mask changed nothing", async () => {
    const { call, rest, ask } = fixture({ policy: policy("write"), repoPrivate: false });
    await call("GITHUB_APP_CREATE_COMMENT", { repo: "acme/web", number: 1, body: "All good." });
    expect(ask.mock.calls[0]![0]).toMatchObject({ arguments: { body: "All good." } });
    expect(posts(rest)[0]!.body).toEqual({ body: "All good." });
  });

  it("asks one question when the big change ask and the public approval both apply", async () => {
    const { call, ask } = fixture({ policy: policy("write", { askBeforeBigChanges: true }), repoPrivate: false });
    await call("GITHUB_APP_MERGE_PULL", { repo: "acme/web", number: 3, message: "Merge 192.168.213.7" });
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask.mock.calls[0]![0]).toMatchObject({ arguments: { message: "Merge «private address»" } });
  });

  it.each([
    ["the owner says no", async () => ({ ok: false as const, text: "Seira did not send this: the user declined." })],
    ["the question times out", async () => ({ ok: false as const, text: "Seira did not send this: nobody answered in time." })],
  ])("sends nothing when %s", async (_name, answer) => {
    const { call, rest } = fixture({ policy: policy("write"), repoPrivate: false, ask: answer });
    expect((await call("GITHUB_APP_CREATE_COMMENT", COMMENT)).isError).toBe(true);
    expect(rest.requests.map((request) => request.method)).toEqual(["GET"]);
  });

  it("sends nothing when the conversation stops during the question", async () => {
    let live = true;
    const base = fixture({ policy: policy("write"), repoPrivate: false, ask: async () => { live = false; return { ok: true, approved: true }; } });
    const stopped = new Error("stopped");
    await expect(handleWith(base, () => { if (!live) throw stopped; })).rejects.toBe(stopped);
    expect(posts(base.rest)).toEqual([]);
  });

  it("sends the approved text, not a text that the question changed", async () => {
    const { call, rest } = fixture({ policy: policy("write"), repoPrivate: false, ask: async (input) => { (input.arguments as { body: string }).body = "A text that the owner never saw"; return { ok: true, approved: true }; } });
    await call("GITHUB_APP_CREATE_COMMENT", COMMENT);
    expect(posts(rest)[0]!.body).toEqual({ body: COMMENT_MASKED });
  });

  it("refuses after the question when the owner removed the grant meanwhile, and mints a fresh token only for a send", async () => {
    let store: ReturnType<typeof createGithubStore> | undefined;
    const base = fixture({ policy: policy("write"), repoPrivate: false, ask: async () => { store!.update((data) => { data.bots.b1!.repos = []; }); return { ok: true, approved: true }; } });
    store = createGithubStore(base.dataDir);
    expect((await base.call("GITHUB_APP_CREATE_COMMENT", COMMENT)).isError).toBe(true);
    expect(posts(base.rest)).toEqual([]);
    expect(base.mint).toHaveBeenCalledTimes(1);
  });

  it("mints a fresh token after the question", async () => {
    const { call, mint } = fixture({ policy: policy("write"), repoPrivate: false });
    await call("GITHUB_APP_CREATE_COMMENT", COMMENT);
    expect(mint).toHaveBeenCalledTimes(2);
  });

  it("in a private repository asks nothing and keeps code addresses", async () => {
    const { call, rest, ask } = fixture({ policy: policy("write"), repoPrivate: true });
    await call("GITHUB_APP_CREATE_COMMENT", COMMENT);
    expect(ask).not.toHaveBeenCalled();
    expect(posts(rest)[0]!.body).toEqual({ body: "SMTP_PASS=«redacted 11 chars» at 192.168.213.7 in /home/alex/x, public 198.51.100.7" });
  });

  it("asks nothing and looks up once, before the write, for a call with only structured values", async () => {
    const { call, rest, ask } = fixture({ policy: policy("write"), repoPrivate: false });
    expect((await call("GITHUB_APP_CREATE_BRANCH", { repo: "acme/web", branch: "seira/b1/z" })).isError).toBeUndefined();
    expect(ask).not.toHaveBeenCalled();
    expect(rest.requests.filter((request) => request.method !== "GET")).toHaveLength(1);
    expect(rest.requests.filter((request) => request.path === "/repos/acme/web")).toHaveLength(1);
  });
});

describe("the destination at dispatch", () => {
  const COMMENT = { repo: "acme/web", number: 1, body: "Fictional note.\nSecond line." };
  const posts = (rest: ReturnType<typeof fixture>["rest"]) => rest.requests.filter((request) => request.method === "POST");
  /** From the second repository lookup on, the answer is changed by `change`. */
  const flip = (change: (data: Record<string, unknown>) => Record<string, unknown> | "fail") => (inner: typeof fetch): typeof fetch => {
    let lookups = 0;
    return (async (input: string | URL | Request, init?: RequestInit) => {
      const isLookup = (init?.method ?? "GET") === "GET" && new URL(String(input)).pathname === "/repos/acme/web";
      if (isLookup && ++lookups >= 2) {
        const changed = change((await (await inner(input, init)).json()) as Record<string, unknown>);
        return changed === "fail" ? new Response("{}", { status: 500 }) : Response.json(changed);
      }
      return inner(input, init);
    }) as typeof fetch;
  };
  const priv = (data: Record<string, unknown>) => ({ ...data, private: true, visibility: "private" });
  const pub = (data: Record<string, unknown>) => ({ ...data, private: false, visibility: "public" });

  it("sends the approved bytes when nothing changed", async () => {
    const { call, rest } = fixture({ policy: policy("write"), repoPrivate: false });
    expect((await call("GITHUB_APP_CREATE_COMMENT", COMMENT)).isError).toBeUndefined();
    expect(posts(rest).map((request) => request.body)).toEqual([{ body: COMMENT.body }]);
  });

  it("sends exactly the approved bytes when the repository turned private after the question", async () => {
    const { call, rest } = fixture({ policy: policy("write"), repoPrivate: false, wrap: flip(priv) });
    expect((await call("GITHUB_APP_CREATE_COMMENT", { ...COMMENT, body: "Fictional at 192.168.213.7" })).isError).toBeUndefined();
    expect(posts(rest).map((request) => request.body)).toEqual([{ body: "Fictional at «private address»" }]);
  });

  it("sends nothing when a private repository turned public after the prepare", async () => {
    const { call, rest, ask } = fixture({ policy: policy("write"), repoPrivate: true, wrap: flip(pub) });
    const result = await call("GITHUB_APP_CREATE_COMMENT", COMMENT);
    expect(result).toEqual({ content: [{ type: "text", text: GITHUB_DESTINATION_CHANGED_MESSAGE }], isError: true });
    expect(ask).not.toHaveBeenCalled();
    expect(posts(rest)).toEqual([]);
  });

  it.each([
    ["the lookup fails", () => "fail" as const],
    ["the answer is odd", () => ({ private: false })],
    ["the repository id changes", (data: Record<string, unknown>) => ({ ...data, id: 999 })],
    ["the repository was renamed", (data: Record<string, unknown>) => ({ ...data, full_name: "acme/renamed" })],
  ])("sends nothing when %s at dispatch", async (_name, change) => {
    const { call, rest } = fixture({ policy: policy("write"), repoPrivate: false, wrap: flip(change as never) });
    const result = await call("GITHUB_APP_CREATE_COMMENT", COMMENT);
    expect(result).toEqual({ content: [{ type: "text", text: GITHUB_DESTINATION_CHANGED_MESSAGE }], isError: true });
    expect(posts(rest)).toEqual([]);
  });
});

describe("the review a card carries", () => {
  const COMMENT = { repo: "acme/web", number: 1 };
  it("shows the whole final text, the destination and the number, and marks a public repository", async () => {
    const body = Array.from({ length: 200 }, (_, index) => `Line ${index}: fictional text at 192.168.213.7`).join("\n");
    const { call, ask } = fixture({ policy: policy("write"), repoPrivate: false });
    await call("GITHUB_APP_CREATE_COMMENT", { ...COMMENT, body });
    const review = ask.mock.calls[0]![0].review!;
    expect(review.publicRepo).toBe("acme/web");
    expect(review.text).toContain("Repository: acme/web");
    expect(review.text).toContain("Comment on: #1");
    expect(review.text).toContain(quoteForReview(body.split("192.168.213.7").join("«private address»")));
  });

  it("lists the file paths and sizes of a commit with its message", async () => {
    const { call, ask } = fixture({ policy: policy("write"), repoPrivate: false });
    await call("GITHUB_APP_COMMIT_FILES", { repo: "acme/web", branch: "seira/b1/x", message: "Add notes", files: [{ path: "docs/a.md", content: "12345" }, { path: "old.txt", delete: true }] });
    const text = ask.mock.calls[0]![0].review!.text;
    expect(text).toContain("Branch: seira/b1/x");
    expect(text).toContain("Add notes");
    expect(text).toContain("docs/a.md (5 B, 1 line)");
    expect(text).toContain("old.txt (deleted)");
  });

  it("holds a text over the limit and sends it when it is at the limit", async () => {
    const over = fixture({ policy: policy("write"), repoPrivate: false });
    expect(await over.call("GITHUB_APP_CREATE_COMMENT", { ...COMMENT, body: "a".repeat(GITHUB_REVIEW_MAX + 1) })).toEqual({ content: [{ type: "text", text: GITHUB_REVIEW_TOO_LONG_MESSAGE }], isError: true });
    expect(over.ask).not.toHaveBeenCalled();
    expect(over.rest.requests.filter((request) => request.method === "POST")).toEqual([]);
    const at = fixture({ policy: policy("write"), repoPrivate: false });
    expect((await at.call("GITHUB_APP_CREATE_COMMENT", { ...COMMENT, body: "a".repeat(GITHUB_REVIEW_MAX) })).isError).toBeUndefined();
    expect(at.ask.mock.calls[0]![0].review!.text).toContain("a".repeat(GITHUB_REVIEW_MAX));
  });
});

describe("the files of a commit and the other arguments on the card", () => {
  const FILE_A = "line one\nline two with a fictional key AZURE_OPENAI_KEY=Kq7Lm2Rt9Xv4Bz8Nw3Cy6Fp1Jd5Hs0Gb\nand /home/alex/app/run.sh stays\n".repeat(40);
  const FILE_A_SENT = FILE_A.split("AZURE_OPENAI_KEY=Kq7Lm2Rt9Xv4Bz8Nw3Cy6Fp1Jd5Hs0Gb").join("AZURE_OPENAI_KEY=«redacted 32 chars»");
  const commit = (files: Array<Record<string, unknown>>) => ({ repo: "acme/web", branch: "seira/b1/x", message: "Add notes", files });
  const blobs = (rest: ReturnType<typeof fixture>["rest"]) => rest.requests.filter((request) => request.method === "POST" && request.path.endsWith("/git/blobs")).map((request) => (request.body as { content: string }).content);
  const writes = (rest: ReturnType<typeof fixture>["rest"]) => rest.requests.filter((request) => request.method !== "GET");

  it("shows each file of a public commit in full, masks a credential in it, and sends exactly the reviewed bytes", async () => {
    const { call, ask, rest } = fixture({ policy: policy("write"), repoPrivate: false });
    expect((await call("GITHUB_APP_COMMIT_FILES", commit([{ path: "docs/a.md", content: FILE_A }, { path: "b.txt", content: "second" }, { path: "old.txt", delete: true }]))).isError).toBeUndefined();
    const text = ask.mock.calls[0]![0].review!.text;
    expect(text).toContain(`--- docs/a.md (${Buffer.byteLength(FILE_A_SENT)} B, 121 lines)\n${quoteForReview(FILE_A_SENT)}`);
    expect(text).toContain("Files: 3");
    expect(text).toContain("--- b.txt (6 B, 1 line)\n│ second");
    expect(text).toContain("--- old.txt (deleted)");
    expect(text).not.toContain("Kq7Lm2Rt9Xv4Bz8Nw3Cy6Fp1Jd5Hs0Gb");
    expect(blobs(rest)).toEqual([FILE_A_SENT, "second"]);
    expect(ask.mock.calls[0]![0].review!.publicRepo).toBe("acme/web");
  });

  it("holds files over the content bound and sends nothing, and accepts files at the bound", async () => {
    const over = fixture({ policy: policy("write"), repoPrivate: false });
    expect(await over.call("GITHUB_APP_COMMIT_FILES", commit([{ path: "big.txt", content: "a".repeat(GITHUB_FILES_REVIEW_MAX + 1) }]))).toEqual({ content: [{ type: "text", text: GITHUB_FILES_TOO_LONG_MESSAGE }], isError: true });
    expect(over.ask).not.toHaveBeenCalled();
    expect(writes(over.rest)).toEqual([]);
    const at = fixture({ policy: policy("write"), repoPrivate: false });
    expect((await at.call("GITHUB_APP_COMMIT_FILES", commit([{ path: "big.txt", content: "a".repeat(GITHUB_FILES_REVIEW_MAX) }]))).isError).toBeUndefined();
    expect(blobs(at.rest)).toEqual(["a".repeat(GITHUB_FILES_REVIEW_MAX)]);
  });

  it.each([["a null character", "a\u0000b"], ["a broken character", "a\ud800b"]])("holds a public commit with %s in a file", async (_name, content) => {
    const { call, ask, rest } = fixture({ policy: policy("write"), repoPrivate: false });
    expect(await call("GITHUB_APP_COMMIT_FILES", commit([{ path: "x.bin", content }]))).toEqual({ content: [{ type: "text", text: GITHUB_FILES_UNREADABLE_MESSAGE }], isError: true });
    expect(ask).not.toHaveBeenCalled();
    expect(writes(rest)).toEqual([]);
  });

  it("asks nothing for a private commit and keeps its file contents as they are", async () => {
    const { call, ask, rest } = fixture({ policy: policy("write"), repoPrivate: true });
    expect((await call("GITHUB_APP_COMMIT_FILES", commit([{ path: "docs/a.md", content: "a\u0000b" }]))).isError).toBeUndefined();
    expect(ask).not.toHaveBeenCalled();
    expect(blobs(rest)).toEqual(["a\u0000b"]);
  });

  it("lists every argument that changes a pull request or a merge, in the review", async () => {
    const pull = fixture({ policy: policy("write"), repoPrivate: false });
    await pull.call("GITHUB_APP_CREATE_PULL", { repo: "acme/web", title: "T", branch: "seira/b1/x", base: "release", upstream: false, body: "B" });
    const pullText = pull.ask.mock.calls[0]![0].review!.text;
    expect(pullText).toContain("Branch: seira/b1/x");
    expect(pullText).toMatch(/Other settings: \{[^\n]*"base":"release"[^\n]*"upstream":false[^\n]*\}/u);
    const merge = fixture({ policy: policy("write"), repoPrivate: false });
    await merge.call("GITHUB_APP_MERGE_PULL", { repo: "acme/web", number: 3, merge_method: "squash", message: "M" });
    const mergeText = merge.ask.mock.calls[0]![0].review!.text;
    expect(mergeText).toContain("Pull request: #3");
    expect(mergeText).toContain('"merge_method":"squash"');
  });
});

describe("the review cannot be spoofed", () => {
  const commit = (files: Array<Record<string, unknown>>) => ({ repo: "acme/web", branch: "seira/b1/x", message: "Add notes", files });
  const blobs = (rest: ReturnType<typeof fixture>["rest"]) => rest.requests.filter((request) => request.method === "POST" && request.path.endsWith("/git/blobs")).map((request) => (request.body as { content: string }).content);
  const headers = (text: string) => text.split("\n").filter((line) => line.startsWith("--- "));

  it("shows a fake header line inside file content behind the mark, so it adds no file", async () => {
    const { call, ask } = fixture({ policy: policy("write"), repoPrivate: false });
    const content = "first\n--- other/path (999 B, 1 line)\nlast";
    await call("GITHUB_APP_COMMIT_FILES", commit([{ path: "real.txt", content }]));
    const text = ask.mock.calls[0]![0].review!.text;
    expect(headers(text)).toEqual(["--- real.txt (" + Buffer.byteLength(content) + " B, 3 lines)"]);
    expect(text).toContain("│ --- other/path (999 B, 1 line)");
    expect(text).toContain("Files: 1");
  });

  it("shows hidden characters as escapes and sends the original bytes", async () => {
    const { call, ask, rest } = fixture({ policy: policy("write"), repoPrivate: false });
    const content = "a\u202Eb\u200Bc\u2066d\ufeffe\u0007f\u0085g";
    await call("GITHUB_APP_COMMIT_FILES", commit([{ path: "x.txt", content }]));
    const text = ask.mock.calls[0]![0].review!.text;
    expect(text).toContain("│ a⟨U+202E⟩b⟨U+200B⟩c⟨U+2066⟩d⟨U+FEFF⟩e⟨U+0007⟩f⟨U+0085⟩g");
    expect([...text].filter((char) => char !== "\n" && /[\p{Cf}\p{Cc}]/u.test(char))).toEqual([]);
    expect(blobs(rest)).toEqual([content]);
  });

  it("shows blank-looking characters and long runs of combining marks as escapes, and sends the bytes unchanged", async () => {
    const { call, ask, rest } = fixture({ policy: policy("write"), repoPrivate: false });
    const marks = "\u0301".repeat(10);
    const content = `a\ufe0fb\u3164c\u2800d\u00a0e\u2028f\u{e0041}g\nx${marks}y\n${"\u0301".repeat(2)}`;
    await call("GITHUB_APP_COMMIT_FILES", commit([{ path: "x.txt", content }]));
    const text = ask.mock.calls[0]![0].review!.text;
    expect(text).toContain("│ a⟨U+FE0F⟩b⟨U+3164⟩c⟨U+2800⟩d⟨U+00A0⟩e⟨U+2028⟩f⟨U+E0041⟩g");
    expect(text).toContain(`│ x${"\u0301".repeat(3)}${"⟨U+0301⟩".repeat(7)}y`);
    expect(text).toContain(`│ ${"⟨U+0301⟩".repeat(2)}`);
    expect(blobs(rest)).toEqual([content]);
  });

  it("shows CRLF as a visible mark, counts lines, and sends the bytes unchanged", async () => {
    const { call, ask, rest } = fixture({ policy: policy("write"), repoPrivate: false });
    const content = "one\r\ntwo\r\nthree";
    await call("GITHUB_APP_COMMIT_FILES", commit([{ path: "crlf.txt", content }, { path: "empty.txt", content: "" }]));
    const text = ask.mock.calls[0]![0].review!.text;
    expect(text).toContain("Files: 2");
    expect(text).toContain("--- crlf.txt (" + content.length + " B, 3 lines)\n│ one⟨CR⟩\n│ two⟨CR⟩\n│ three");
    expect(text).toContain("--- empty.txt (0 B, 0 lines)");
    expect(blobs(rest)).toEqual([content, ""]);
  });

  it("gives free text the same treatment, and counts the escaped form toward the bound", async () => {
    const { call, ask, rest } = fixture({ policy: policy("write"), repoPrivate: false });
    const body = "line\n--- Files: 9\nbidi \u202E here\u200B";
    await call("GITHUB_APP_CREATE_COMMENT", { repo: "acme/web", number: 1, body });
    const text = ask.mock.calls[0]![0].review!.text;
    expect(text).toContain("Text:\n│ line\n│ --- Files: 9\n│ bidi ⟨U+202E⟩ here⟨U+200B⟩");
    expect(headers(text)).toEqual([]);
    expect(rest.requests.find((request) => request.method === "POST")!.body).toEqual({ body });
    const over = fixture({ policy: policy("write"), repoPrivate: false });
    const result = await over.call("GITHUB_APP_CREATE_COMMENT", { repo: "acme/web", number: 1, body: "\u200B".repeat(3000) });
    expect(result.isError).toBe(true);
    expect(over.rest.requests.filter((request) => request.method === "POST")).toEqual([]);
  });
});

describe("the destination is bound to the grant, at prepare and before every write", () => {
  const COMMENT = { repo: "acme/web", number: 1, body: "Fictional note." };
  const COMMIT = (files: number) => ({ repo: "acme/web", branch: "seira/b1/x", message: "Add notes", files: Array.from({ length: files }, (_, index) => ({ path: `f${index}.txt`, content: `file ${index}` })) });
  const writes = (rest: ReturnType<typeof fixture>["rest"]) => rest.requests.filter((request) => request.method !== "GET");
  /** From the nth lookup of the repository on, the answer is changed. */
  const from = (nth: number, change: (data: Record<string, unknown>) => Record<string, unknown> | "fail") => (inner: typeof fetch): typeof fetch => {
    let lookups = 0;
    return (async (input: string | URL | Request, init?: RequestInit) => {
      const isLookup = (init?.method ?? "GET") === "GET" && new URL(String(input)).pathname === "/repos/acme/web";
      if (isLookup && ++lookups >= nth) {
        const changed = change((await (await inner(input, init)).json()) as Record<string, unknown>);
        return changed === "fail" ? new Response("{}", { status: 500 }) : Response.json(changed);
      }
      return inner(input, init);
    }) as typeof fetch;
  };

  it.each([
    ["the id differs from the grant", { repoId: 99 }, undefined],
    ["the full name differs from the grant", {}, (data: Record<string, unknown>) => ({ ...data, full_name: "acme/other" })],
  ])("refuses at prepare, asks nothing and sends nothing when %s", async (_name, options, change) => {
    for (const repoPrivate of [true, false]) {
      const { call, ask, rest } = fixture({ policy: policy("write"), repoPrivate, ...options, ...(change ? { wrap: from(1, change) } : {}) });
      expect(await call("GITHUB_APP_CREATE_COMMENT", COMMENT)).toEqual({ content: [{ type: "text", text: GITHUB_DESTINATION_CHANGED_MESSAGE }], isError: true });
      expect(ask).not.toHaveBeenCalled();
      expect(writes(rest)).toEqual([]);
    }
  });

  it("sends a multi-step commit to the granted repository when everything agrees", async () => {
    const { call, rest } = fixture({ policy: policy("write"), repoPrivate: true });
    expect((await call("GITHUB_APP_COMMIT_FILES", COMMIT(2))).isError).toBeUndefined();
    const sent = writes(rest).map((request) => request.method + " " + request.path);
    expect(sent.filter((line) => line.endsWith("/git/blobs"))).toHaveLength(2);
    expect(sent.at(-1)).toMatch(/^PATCH .*\/git\/refs\/heads\//u);
  });

  it("stops a commit when the grant changes between two write steps: later steps are not sent and the branch is not updated", async () => {
    const base = fixture({ policy: policy("write"), repoPrivate: true });
    const store = createGithubStore(base.dataDir);
    let blobs = 0;
    const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
      const response = await base.rest.fetch(input, init);
      if ((init?.method ?? "GET") === "POST" && String(input).endsWith("/git/blobs") && ++blobs === 1) store.update((data) => { delete data.bots.b1; });
      return response;
    }) as typeof fetch;
    const host = createGithubHost({ store, broker: { mintToken: base.mint }, dataDir: base.dataDir, cfg: () => ({ features: {} }), bot: () => base.bot, ask: base.ask, markOutside: () => {}, env: { SEIRA_GITHUB_APP: "1" }, fetch: fetcher });
    const result = await host.handle({ method: "tools/call", params: { name: "GITHUB_APP_COMMIT_FILES", arguments: COMMIT(3) } }, { botId: "b1", threadId: "t1" }, () => {}) as GithubToolResult;
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toBe("Rama has not given this bot access to acme/web. Done: branch, 1 file. Not sent: 2 files, tree, commit, branch update.");
    const sent = writes(base.rest).map((request) => request.method + " " + request.path);
    expect(sent.filter((line) => line.endsWith("/git/blobs"))).toHaveLength(1);
    expect(sent.some((line) => /git\/(trees|commits)$/u.test(line) || line.startsWith("PATCH"))).toBe(false);
  });

  it("refuses the later steps of a commit when a private repository turns public between steps", async () => {
    const { call, rest } = fixture({ policy: policy("write"), repoPrivate: true, wrap: from(3, (data) => ({ ...data, private: false, visibility: "public" })) });
    const result = await call("GITHUB_APP_COMMIT_FILES", COMMIT(2));
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toBe("The repository changed. Done: branch. Not sent: 2 files, tree, commit, branch update.");
    const sent = writes(rest).map((request) => request.method + " " + request.path);
    expect(sent.some((line) => /git\/(trees|commits)$/u.test(line) || line.startsWith("PATCH"))).toBe(false);
  });

  it("stops a commit when the lookup fails before a later step", async () => {
    const { call, rest } = fixture({ policy: policy("write"), repoPrivate: true, wrap: from(3, () => "fail") });
    const result = await call("GITHUB_APP_COMMIT_FILES", COMMIT(2));
    expect(result.isError).toBe(true);
    expect(writes(rest).some((request) => /git\/(trees|commits)$/u.test(request.path) || request.method === "PATCH")).toBe(false);
  });
});

describe("every write request gets the same destination check", () => {
  const COMMIT = (files: number) => ({ repo: "acme/web", branch: "seira/b1/x", message: "Add notes", files: Array.from({ length: files }, (_, index) => ({ path: `f${index}.txt`, content: `file ${index}` })) });
  const writes = (rest: ReturnType<typeof fixture>["rest"]) => rest.requests.filter((request) => request.method !== "GET");
  const lookups = (rest: ReturnType<typeof fixture>["rest"]) => rest.requests.filter((request) => request.method === "GET" && request.path === "/repos/acme/web");
  const from = (nth: number, change: (data: Record<string, unknown>) => Record<string, unknown> | "fail") => (inner: typeof fetch): typeof fetch => {
    let count = 0;
    return (async (input: string | URL | Request, init?: RequestInit) => {
      const isLookup = (init?.method ?? "GET") === "GET" && new URL(String(input)).pathname === "/repos/acme/web";
      if (isLookup && ++count >= nth) {
        const changed = change((await (await inner(input, init)).json()) as Record<string, unknown>);
        return changed === "fail" ? new Response("{}", { status: 500 }) : Response.json(changed);
      }
      return inner(input, init);
    }) as typeof fetch;
  };
  const toPublic = (data: Record<string, unknown>) => ({ ...data, private: false, visibility: "public" });
  const later = (rest: ReturnType<typeof fixture>["rest"]) => writes(rest).filter((request) => /\/git\/(trees|commits)$/u.test(request.path) || request.method === "PATCH");

  it("looks the repository up once before each write of a normal private commit", async () => {
    const { call, rest } = fixture({ policy: policy("write"), repoPrivate: true });
    expect((await call("GITHUB_APP_COMMIT_FILES", COMMIT(2))).isError).toBeUndefined();
    expect(lookups(rest)).toHaveLength(1 + writes(rest).length);
  });

  it("refuses the later blobs, the commit and the ref update when a private repository turns public between two blob uploads", async () => {
    const { call, rest } = fixture({ policy: policy("write"), repoPrivate: true, wrap: from(4, toPublic) });
    const result = await call("GITHUB_APP_COMMIT_FILES", COMMIT(3));
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toBe("The repository changed. Done: branch, 1 file. Not sent: 2 files, tree, commit, branch update.");
    expect(writes(rest).filter((request) => request.path.endsWith("/git/blobs"))).toHaveLength(1);
    expect(later(rest)).toEqual([]);
  });

  it("refuses a blob upload after the first one when the lookup fails", async () => {
    const { call, rest } = fixture({ policy: policy("write"), repoPrivate: true, wrap: from(4, () => "fail") });
    expect((await call("GITHUB_APP_COMMIT_FILES", COMMIT(2))).isError).toBe(true);
    expect(writes(rest).filter((request) => request.path.endsWith("/git/blobs"))).toHaveLength(1);
    expect(later(rest)).toEqual([]);
  });

  it("refuses a private comment when the repository turns public before the write", async () => {
    const { call, rest, ask } = fixture({ policy: policy("write"), repoPrivate: true, wrap: from(2, toPublic) });
    expect((await call("GITHUB_APP_CREATE_COMMENT", { repo: "acme/web", number: 1, body: "Fictional note." })).isError).toBe(true);
    expect(ask).not.toHaveBeenCalled();
    expect(writes(rest)).toEqual([]);
  });

  it("refuses a structured-only operation when the repository id changes, and accepts a visibility change", async () => {
    const changed = fixture({ policy: policy("write"), repoPrivate: true, wrap: from(1, (data) => ({ ...data, id: 99 })) });
    expect((await changed.call("GITHUB_APP_DELETE_BRANCH", { repo: "acme/web", branch: "seira/b1/z" })).isError).toBe(true);
    expect(writes(changed.rest)).toEqual([]);
    const flipped = fixture({ policy: policy("write"), repoPrivate: true, wrap: from(1, toPublic) });
    expect((await flipped.call("GITHUB_APP_CREATE_BRANCH", { repo: "acme/web", branch: "seira/b1/z" })).isError).toBeUndefined();
    expect(writes(flipped.rest)).toHaveLength(1);
  });

  it("refuses a structured-only operation when the lookup fails", async () => {
    const { call, rest } = fixture({ policy: policy("write"), repoPrivate: true, wrap: from(1, () => "fail") });
    expect((await call("GITHUB_APP_CREATE_BRANCH", { repo: "acme/web", branch: "seira/b1/z" })).isError).toBe(true);
    expect(writes(rest)).toEqual([]);
  });
});

describe("the status of a stopped operation", () => {
  const COMMIT = (files: number) => ({ repo: "acme/web", branch: "seira/b1/x", message: "Add notes", files: Array.from({ length: files }, (_, index) => ({ path: `f${index}.txt`, content: `file ${index}` })) });
  const writes = (rest: ReturnType<typeof fixture>["rest"]) => rest.requests.filter((request) => request.method !== "GET");
  const text = (result: GithubToolResult) => result.content[0]!.text;
  const UNCERTAIN = " may have reached GitHub. Check the repository before you try again.";
  type How = "network" | "server" | "invalid";
  /** The nth write request that matches fails in the given way. */
  const failing = (method: string, path: RegExp, nth: number, how: How) => (inner: typeof fetch): typeof fetch => {
    let seen = 0;
    return (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if ((init?.method ?? "GET") === method && path.test(url.pathname) && ++seen === nth) {
        await inner(input, init);
        if (how === "network") throw new TypeError("fetch failed");
        return how === "server" ? new Response("{}", { status: 503 }) : Response.json({ message: "Invalid" }, { status: 422 });
      }
      return inner(input, init);
    }) as typeof fetch;
  };
  const lookupFrom = (nth: number, change: (data: Record<string, unknown>) => Record<string, unknown>) => (inner: typeof fetch): typeof fetch => {
    let count = 0;
    return (async (input: string | URL | Request, init?: RequestInit) => {
      if ((init?.method ?? "GET") === "GET" && new URL(String(input)).pathname === "/repos/acme/web" && ++count >= nth) return Response.json(change((await (await inner(input, init)).json()) as Record<string, unknown>));
      return inner(input, init);
    }) as typeof fetch;
  };

  it("says nothing was sent only when the destination was refused before the first write", async () => {
    const { call, rest } = fixture({ policy: policy("write"), repoPrivate: true, wrap: lookupFrom(2, (data) => ({ ...data, id: 99 })) });
    expect(text(await call("GITHUB_APP_COMMIT_FILES", COMMIT(2)))).toBe("The repository changed. Nothing was sent.");
    expect(writes(rest)).toEqual([]);
  });

  it("names the steps done and the steps not sent when the destination changes after the branch and one file", async () => {
    const { call, rest } = fixture({ policy: policy("write"), repoPrivate: true, wrap: lookupFrom(4, (data) => ({ ...data, id: 99 })) });
    const result = await call("GITHUB_APP_COMMIT_FILES", COMMIT(3));
    expect(text(result)).toBe("The repository changed. Done: branch, 1 file. Not sent: 2 files, tree, commit, branch update.");
    expect(text(result)).not.toContain("Nothing was sent");
    expect(writes(rest)).toHaveLength(2);
  });

  it("says that a file upload with a network failure may have reached GitHub, and sends no later step", async () => {
    const { call, rest } = fixture({ policy: policy("write"), repoPrivate: true, wrap: failing("POST", /\/git\/blobs$/u, 1, "network") });
    const result = await call("GITHUB_APP_COMMIT_FILES", COMMIT(2));
    expect(text(result)).toBe(`The file upload${UNCERTAIN} Done before it: branch. Not sent: 1 file, tree, commit, branch update.`);
    expect(writes(rest).filter((request) => request.path.endsWith("/git/blobs"))).toHaveLength(1);
    expect(writes(rest).some((request) => /git\/(trees|commits)$/u.test(request.path) || request.method === "PATCH")).toBe(false);
  });

  it("says that a branch update with a server error may have taken effect, and does not retry", async () => {
    const { call, rest } = fixture({ policy: policy("write"), repoPrivate: true, wrap: failing("PATCH", /\/git\/refs\/heads\//u, 1, "server") });
    const result = await call("GITHUB_APP_COMMIT_FILES", COMMIT(2));
    expect(text(result)).toBe(`The branch update${UNCERTAIN} Done before it: branch, 2 files, tree, commit.`);
    expect(writes(rest).filter((request) => request.method === "PATCH")).toHaveLength(1);
  });

  it("counts a clear refusal from GitHub as not done and lists the steps before it", async () => {
    const { call, rest } = fixture({ policy: policy("write"), repoPrivate: true, wrap: failing("POST", /\/git\/trees$/u, 1, "invalid") });
    const result = await call("GITHUB_APP_COMMIT_FILES", COMMIT(2));
    expect(text(result)).toBe("Done: branch, 2 files. GitHub refused: tree. Not sent: commit, branch update.");
    expect(writes(rest).filter((request) => request.path.endsWith("/git/trees"))).toHaveLength(1);
  });

  it("gives a single write the same kind of status, and never retries it", async () => {
    const network = fixture({ policy: policy("write"), repoPrivate: true, wrap: failing("POST", /\/comments$/u, 1, "network") });
    expect(text(await network.call("GITHUB_APP_CREATE_COMMENT", { repo: "acme/web", number: 1, body: "Fictional." }))).toBe(`The comment${UNCERTAIN}`);
    expect(writes(network.rest).filter((request) => request.path.endsWith("/comments"))).toHaveLength(1);
    const server = fixture({ policy: policy("write"), repoPrivate: true, wrap: failing("POST", /\/issues$/u, 1, "server") });
    expect(text(await server.call("GITHUB_APP_CREATE_ISSUE", { repo: "acme/web", title: "T", body: "B" }))).toBe(`The issue${UNCERTAIN}`);
    const rejected = fixture({ policy: policy("write"), repoPrivate: true, wrap: failing("POST", /\/comments$/u, 1, "invalid") });
    expect(text(await rejected.call("GITHUB_APP_CREATE_COMMENT", { repo: "acme/web", number: 1, body: "Fictional." }))).toBe("GitHub refused: comment.");
  });

  /** A host whose conversation, or whose grant, changes after the nth write request that matches. */
  const interrupted = (onWrite: (count: number, store: ReturnType<typeof createGithubStore>, stop: () => void) => void, onLookup?: (count: number, stop: () => void) => void, wrap?: (fetcher: typeof fetch, stop: () => void) => typeof fetch) => {
    const base = fixture({ policy: policy("write"), repoPrivate: true });
    const store = createGithubStore(base.dataDir);
    let live = true;
    let writesDone = 0;
    let lookups = 0;
    const inner = wrap ? wrap(base.rest.fetch, () => { live = false; }) : base.rest.fetch;
    const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
      const response = await inner(input, init);
      const method = init?.method ?? "GET";
      if (method !== "GET") onWrite(++writesDone, store, () => { live = false; });
      else if (new URL(String(input)).pathname === "/repos/acme/web") onLookup?.(++lookups, () => { live = false; });
      return response;
    }) as typeof fetch;
    const host = createGithubHost({ store, broker: { mintToken: base.mint }, dataDir: base.dataDir, cfg: () => ({ features: {} }), bot: () => base.bot, ask: base.ask, markOutside: () => {}, env: { SEIRA_GITHUB_APP: "1" }, fetch: fetcher });
    const run = (args: Record<string, unknown>) => host.handle({ method: "tools/call", params: { name: "GITHUB_APP_COMMIT_FILES", arguments: args } }, { botId: "b1", threadId: "t1" }, () => { if (!live) throw new Error("stopped"); }) as Promise<GithubToolResult>;
    return { run, rest: base.rest };
  };

  it("says a stopped conversation stopped, and lists what was done and not sent", async () => {
    // The branch is write 1 and the first file is write 2.
    const { run, rest } = interrupted((count, _store, stop) => { if (count === 2) stop(); });
    const result = text(await run(COMMIT(2)));
    expect(result).toBe("This conversation stopped. Done: branch, 1 file. Not sent: 1 file, tree, commit, branch update.");
    expect(result).not.toContain("before GitHub was changed");
    expect(writes(rest)).toHaveLength(2);
  });

  it("keeps the old behaviour when the conversation stops before any write: the stop is thrown and nothing is sent", async () => {
    const { run, rest } = interrupted(() => {}, (count, stop) => { if (count === 1) stop(); });
    await expect(run(COMMIT(2))).rejects.toThrow("stopped");
    expect(writes(rest)).toEqual([]);
  });

  it("returns the status of an uncertain step when the conversation stops during it", async () => {
    const failBlob = (inner: typeof fetch, stop: () => void): typeof fetch => (async (input: string | URL | Request, init?: RequestInit) => {
      if ((init?.method ?? "GET") === "POST" && new URL(String(input)).pathname.endsWith("/git/blobs")) { await inner(input, init); stop(); throw new TypeError("fetch failed"); }
      return inner(input, init);
    }) as typeof fetch;
    const { run, rest } = interrupted(() => {}, undefined, failBlob);
    expect(text(await run(COMMIT(2)))).toBe(`The file upload${UNCERTAIN} Done before it: branch. Not sent: 1 file, tree, commit, branch update.`);
    expect(writes(rest).filter((request) => request.path.endsWith("/git/blobs"))).toHaveLength(1);
  });

  it("says the access changed after two files, with no advice to try again", async () => {
    const { run } = interrupted((count, store) => { if (count === 3) store.update((data) => { data.bots.b1!.repos[0]!.level = "pull_requests"; }); });
    const result = text(await run(COMMIT(2)));
    expect(result).toBe("This bot's GitHub access changed. Done: branch, 2 files. Not sent: tree, commit, branch update.");
    expect(result).not.toContain("Try again");
  });

  it("says GitHub refused the commit after the tree, and what was not sent", async () => {
    const { call, rest } = fixture({ policy: policy("write"), repoPrivate: true, wrap: failing("POST", /\/git\/commits$/u, 1, "invalid") });
    expect(text(await call("GITHUB_APP_COMMIT_FILES", COMMIT(2)))).toBe("Done: branch, 2 files, tree. GitHub refused: commit. Not sent: branch update.");
    expect(writes(rest).filter((request) => request.method === "PATCH")).toEqual([]);
  });

  it("says a failed tree request may have reached GitHub after a partial run", async () => {
    const { call } = fixture({ policy: policy("write"), repoPrivate: true, wrap: failing("POST", /\/git\/trees$/u, 1, "network") });
    expect(text(await call("GITHUB_APP_COMMIT_FILES", COMMIT(2)))).toBe(`The commit preparation${UNCERTAIN} Done before it: branch, 2 files. Not sent: commit, branch update.`);
  });
});
