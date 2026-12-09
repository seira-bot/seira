import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const script = join(import.meta.dirname, "build-npm-package.mjs");
let root;
let pkg;
let readme;
let run;
let head;

const git = (cwd, ...args) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });

function scaffold(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(dir, "scripts"));
  cpSync(script, join(dir, "scripts", "build-npm-package.mjs"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "1.2.3", dependencies: { "@1password/sdk": "^1", "@duckdb/node-api": "^1", "@resvg/resvg-js": "^2" } }));
  writeFileSync(join(dir, "LICENSE"), "license");
  mkdirSync(join(dir, "dist-server"));
  writeFileSync(join(dir, "dist-server", "index.js"), "");
  writeFileSync(join(dir, "dist-server", "seira.js"), "");
  mkdirSync(join(dir, "dist"));
  writeFileSync(join(dir, "dist", "index.html"), "");
  return dir;
}

beforeAll(() => {
  root = scaffold("npm-package-");
  git(root, "init", "-q");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "first");
  head = git(root, "rev-parse", "HEAD").stdout.trim();
  run = spawnSync(process.execPath, [join(root, "scripts", "build-npm-package.mjs")], { encoding: "utf8" });
  pkg = JSON.parse(readFileSync(join(root, "release", "npm", "package.json"), "utf8"));
  readme = readFileSync(join(root, "release", "npm", "README.md"), "utf8");
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("the npm package", () => {
  it("is @seira-bot/seira, public, with the seira command", () => {
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("@seira-bot/seira@1.2.3");
    expect(pkg.name).toBe("@seira-bot/seira");
    expect(pkg.version).toBe("1.2.3");
    expect(pkg.bin).toEqual({ seira: "cli.js" });
    expect(pkg.publishConfig).toEqual({ access: "public" });
  });

  it("points at the Seira repository", () => {
    expect(pkg.repository).toEqual({ type: "git", url: "git+https://github.com/seira-bot/seira.git" });
    expect(pkg.homepage).toBe("https://seira.bot");
    expect(pkg.keywords).toContain("seira");
  });

  it("tells people to install and run the new package", () => {
    expect(readme).toContain("# @seira-bot/seira");
    expect(readme).toContain("npm install -g @seira-bot/seira");
    expect(readme).toContain("npx @seira-bot/seira");
    expect(readme).not.toContain("npm uninstall -g seira");
    expect(readme).not.toMatch(/npx seira|(?<!un)install -g seira|milind-soni/);
  });
});

describe("gitHead", () => {
  it("is the commit of the checkout", () => {
    expect(head).toMatch(/^[0-9a-f]{40}$/);
    expect(pkg.gitHead).toBe(head);
  });

  it("is left out, with a warning, when the checkout has no git commit", () => {
    const bare = scaffold("npm-package-nogit-");
    try {
      // GIT_CEILING_DIRECTORIES stops git from finding a repo above the temp dir.
      const result = spawnSync(process.execPath, [join(bare, "scripts", "build-npm-package.mjs")], {
        encoding: "utf8",
        env: { ...process.env, GIT_CEILING_DIRECTORIES: tmpdir() },
      });
      expect(result.status).toBe(0);
      expect(result.stderr).toContain("no gitHead");
      expect(JSON.parse(readFileSync(join(bare, "release", "npm", "package.json"), "utf8"))).not.toHaveProperty("gitHead");
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }
  });
});
