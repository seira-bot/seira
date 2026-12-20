import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { distrustHomePrograms, distrustLimitedBoxFolders } from "./bot-box/program-trust.ts";
import { githubGitLogin, levelMayUseGithubSignIn } from "./github-git-login.ts";

const ORIGIN = "https://github.com/owner/private.git";
let base: string, gh: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "git-login-"));
  mkdirSync(join(base, "a folder"));
  gh = join(base, "a folder", "gh");
  writeFileSync(gh, `#!/bin/sh\n[ "$1 $2 $3" = "auth git-credential get" ] || exit 1\necho "username=user-of-$HOME"\necho "password=from-gh"\n`, { mode: 0o755 });
});
afterEach(() => {
  distrustHomePrograms(null);
  distrustLimitedBoxFolders(null);
  rmSync(base, { recursive: true, force: true });
});

describe("githubGitLogin", () => {
  it.each([
    "https://gitlab.com/owner/private.git",
    "https://github.com.example.com/owner/private.git",
    "https://example.com/github.com/private.git",
    "https://gist.github.com/owner/private.git",
    "https://github.com:8443/owner/private.git",
    "https://user@github.com/owner/private.git",
    "http://github.com/owner/private.git",
    "ssh://git@github.com/owner/private.git",
    "/srv/github.com/private.git",
  ])("gives no sign-in for %s", (origin) => {
    expect(githubGitLogin(origin, () => [gh])).toBeNull();
  });

  it("gives no sign-in without a gh that can run", () => {
    expect(githubGitLogin(ORIGIN, () => [])).toBeNull();
    expect(githubGitLogin(ORIGIN, () => [join(base, "missing")])).toBeNull();
  });

  it("gives no sign-in while a boxed bot can write the server's home", () => {
    distrustHomePrograms(base);
    expect(githubGitLogin(ORIGIN, () => [gh])).toBeNull();
  });

  it.skipIf(process.platform === "win32")("runs no gh that a limited bot can write, also behind a link, and takes the next one", () => {
    const link = join(base, "gh-link"), own = join(base, "own-gh");
    symlinkSync(gh, link);
    writeFileSync(own, "#!/bin/sh\n", { mode: 0o755 });
    expect(githubGitLogin(ORIGIN, () => [link])?.env.SEIRA_GH).toBe(link);
    distrustLimitedBoxFolders([], () => [join(base, "a folder")]);
    expect(githubGitLogin(ORIGIN, () => [gh, link])).toBeNull();
    expect(githubGitLogin(ORIGIN, () => [gh, link, own])?.env.SEIRA_GH).toBe(own);
  });

  it.skipIf(process.platform === "win32")("lets git ask gh for github.com alone, and never holds the token itself", () => {
    const login = githubGitLogin(ORIGIN, () => [gh], { HOME: join(base, "home"), GH_CONFIG_DIR: "/gh-config", GH_TOKEN: "secret", OTHER: "x" })!;
    expect(login.env).toEqual({ SEIRA_GH: gh, SEIRA_GH_HOME: join(base, "home"), GH_CONFIG_DIR: "/gh-config", GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" });
    expect(JSON.stringify(login)).not.toContain("from-gh");
    const fill = (host: string) => execFileSync("git", ["-c", "credential.helper=", "-c", "core.askPass=", ...login.git, "credential", "fill"], {
      input: `protocol=https\nhost=${host}\n\n`, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
      env: { ...login.env, PATH: process.env.PATH, HOME: base, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" },
    });
    expect(fill("github.com")).toContain(`username=user-of-${join(base, "home")}\npassword=from-gh\n`);
    expect(() => fill("example.com")).toThrow();
  });
});

describe("levelMayUseGithubSignIn", () => {
  it.each(["ask", "edits", "custom"] as const)("gives no sign-in to a bot that asks before commands (%s)", (level) => {
    expect(levelMayUseGithubSignIn(level)).toBe(false);
  });

  it.each(["auto", "full"] as const)("keeps the sign-in for a bot that runs commands without asking (%s)", (level) => {
    expect(levelMayUseGithubSignIn(level)).toBe(true);
  });

  it("is checked against the conversation's own level for both the prune check and the restore", () => {
    const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    const start = source.indexOf("function mayUseGithubSignIn(");
    expect(start).toBeGreaterThan(0);
    expect(source.slice(start, source.indexOf("\n}\n", start))).toMatch(/levelMayUseGithubSignIn\(approvalModeForTurn\(bot, false, threadId\)\)/);
    expect(source).toMatch(/restorePrunedClones\([^;]*publicHttpsOrigin\(\{ signIn: mayUseGithubSignIn\(bot\.id, threadId\) \}\)/);
    expect(source).toMatch(/startWorkspacePrune\(\{[\s\S]*?signIn: mayUseGithubSignIn\(botId, threadId\)/);
  });
});
