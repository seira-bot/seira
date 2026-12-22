// A read-only database tool behind a command MCP server, in the real box of a bot limited to its chosen folders (#1156).
import { spawn } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { BotBox } from "./bot-box/box.ts";
import { detectBox } from "./bot-box/detect.ts";
import type { TurnFolders } from "./folder-access.ts";

const GATE = join(dirname(fileURLToPath(import.meta.url)), "mcp-gate.ts");
const ENV = { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin" };
const detection = detectBox({ env: ENV });

/** A search tool that opens its database read-only and answers with the first page, or with the error's own words. */
const SEARCH = `
const { createInterface } = require("node:readline");
const { DatabaseSync } = require("node:sqlite");
createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method !== "tools/call") return process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
  let text;
  try { text = new DatabaseSync(msg.params.arguments.path, { readOnly: true }).prepare("SELECT title FROM pages").get().title; }
  catch (error) { text = "error:" + error.message; }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text }] } }) + "\\n");
});
`;

describe.skipIf(detection.box !== "bwrap")(`a command MCP server's database in a limited bot's box (${detection.box === "bwrap" ? "bubblewrap works here" : `skipped: ${detection.reason}`})`, () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "seira-mcp-box-")));
  const home = join(root, "home"), dataDir = join(home, ".seira"), project = join(home, "project"), wiki = join(home, "wiki");
  const plain = join(wiki, "plain.db"), wal = join(wiki, "wal.db");
  let folders: TurnFolders | null = null;
  const box = new BotBox();

  beforeAll(async () => {
    for (const dir of [join(dataDir, "workspaces", "bot-1"), project, wiki]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(project, "search.cjs"), SEARCH);
    for (const [path, mode] of [[plain, "DELETE"], [wal, "WAL"]] as const) {
      const db = new DatabaseSync(path);
      db.exec(`PRAGMA journal_mode=${mode}; CREATE TABLE pages (title TEXT); INSERT INTO pages VALUES ('synthetic page')`);
      db.close();
    }
    box.scopeFolders(() => folders);
    expect((await box.start({ dataDir, home, port: 1, env: ENV, denyEnv: new Set(), log: () => {} })).box).toBe("bwrap");
  });
  afterAll(async () => { await box.stop(); rmSync(root, { recursive: true, force: true }); });

  /** Starts the gate and the tool in the bot's box, from `cwd`, and returns what the tool answered. */
  const search = async (path: string, cwd = project): Promise<string> => {
    const env = { ...ENV, HOME: home, SEIRA_GATE_NAME: "wiki", SEIRA_GATE_UPSTREAM: JSON.stringify({ command: process.execPath, args: ["--no-warnings", join(project, "search.cjs")] }) };
    const wrapped = box.wrap({ command: process.execPath, args: ["--experimental-strip-types", "--no-warnings", GATE], cwd, env, conversationBot: "bot-1", threadId: "thread-1" })!;
    const child = spawn(wrapped.command, wrapped.args, { env: { ...wrapped.env }, stdio: ["pipe", "pipe", "pipe", ...wrapped.extraFds] });
    for (const fd of wrapped.extraFds) try { closeSync(fd); } catch {}
    let stderr = "";
    child.stderr!.on("data", (chunk) => { stderr += chunk; });
    try {
      return await new Promise<string>((resolve, reject) => {
        child.once("exit", (code) => reject(new Error(`gate exited ${code}: ${stderr}`)));
        createInterface({ input: child.stdout! }).once("line", (line) => resolve(JSON.parse(line).result.content[0].text));
        child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search", arguments: { path } } })}\n`);
      });
    } finally {
      const closed = new Promise((resolve) => child.once("close", resolve));
      child.kill();
      await closed;
      wrapped.release();
    }
  };
  const allow = (...grants: TurnFolders["grants"]) => { folders = { limited: true, grants: [{ path: project, write: true }, ...grants] }; };

  it("fails like the report when the database is outside the chosen folders, whatever folder the tool starts in", async () => {
    allow();
    expect(await search(plain)).toBe("error:unable to open database file");
    expect(await search(plain, join(dataDir, "workspaces", "bot-1"))).toBe("error:unable to open database file");
  }, 60_000);

  it("reads the database once its folder is a chosen folder, read-only", async () => {
    allow({ path: wiki, write: false });
    expect(await search(plain)).toBe("synthetic page");
  }, 60_000);

  it("needs a folder it can change for a WAL database that no other program has open", async () => {
    allow({ path: wiki, write: false });
    expect(await search(wal)).toBe("error:unable to open database file");
    allow({ path: wiki, write: true });
    expect(await search(wal)).toBe("synthetic page");
  }, 60_000);
});
