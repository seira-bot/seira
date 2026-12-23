// An added Command Code account in a real bot box, where one can run: what a tool of its bot can read. Synthetic keys only.
import { spawn } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { botBox } from "../../bot-box/box.ts";
import { detectBox } from "../../bot-box/detect.ts";
import { DATA_DIR } from "../../config.ts";
import { boxedSpawn } from "../../procs.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import {
  addedAccountEnvironment, API_KEY_ENV, commandCodeHome, commandCodeKeySignIn, newCommandCodeAccountId, outsideLoginPaths, removeCommandCodeAccount,
} from "./command-code-accounts.ts";
import { launchBox } from "./launch.ts";

const detection = detectBox({ env: { ...process.env, SEIRA_BOT_BOX: "1" } });
const available = detection.box === "bwrap" && detection.tools !== null;

/** Run by the box as a bot's tool would: prints every file it can read of the paths it is given. */
const TOOL = `
const { readFileSync, readdirSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const [home, accounts, ...files] = process.argv.slice(1);
const list = (path) => { try { return readdirSync(path); } catch { return []; } };
for (const name of list(accounts)) {
  files.push(join(accounts, name), join(accounts, name, "account.json"), join(accounts, name, "home", "session.json"));
}
for (const pid of list("/proc").filter((name) => /^[0-9]+$/.test(name))) files.push(join("/proc", pid, "environ"));
const read = files.flatMap((path) => { try { return [readFileSync(path, "utf8")]; } catch { return []; } });
writeFileSync(join(process.env.HOME, "new.json"), "written");
try { writeFileSync(join(home, ".commandcode", "auth.json"), "changed"); } catch {}
console.log(JSON.stringify({ home: process.env.HOME, key: process.env.COMMAND_CODE_API_KEY, read }));
`;

describe.skipIf(!available)(`an added Command Code account in a real box (${available ? "bubblewrap works here" : `skipped: ${detection.reason}`})`, () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "seira-command-code-box-")));
  const home = join(root, "home"), cwd = join(DATA_DIR, "task-workspaces", "bot-1", "thread-1"), kept = join(home, "kept-elsewhere.json");
  const own = newCommandCodeAccountId(), sibling = newCommandCodeAccountId();
  beforeAll(async () => {
    vi.stubEnv("HOME", home);
    mkdirSync(join(home, ".commandcode"), { recursive: true });
    for (const folder of [cwd, join(DATA_DIR, "workspaces", "bot-1")]) mkdirSync(folder, { recursive: true });
    writeFileSync(join(home, "project.txt"), "the-project");
    writeFileSync(join(home, ".commandcode", "auth.json"), "outside-login");
    writeFileSync(kept, "linked-login");
    symlinkSync(kept, join(home, ".commandcode", "auth.staging.json"));
    for (const [id, key] of [[own, "synthetic-key-own"], [sibling, "synthetic-key-sibling"]] as const) {
      const signIn = commandCodeKeySignIn(id, async () => {});
      const { flowId } = await signIn.startAuthentication();
      await signIn.completeAuthentication(flowId!, key);
      writeFileSync(join(commandCodeHome(id), "session.json"), `session-of-${key}`);
    }
    await botBox.start({ dataDir: DATA_DIR, home, port: 18_801, denyEnv: new Set([API_KEY_ENV]), env: { ...process.env, SEIRA_BOT_BOX: "1" }, log: () => {} });
  });
  afterAll(async () => {
    await botBox.stop();
    for (const id of [own, sibling]) removeCommandCodeAccount(id);
    vi.unstubAllEnvs();
    await removeTempDir(root);
  });

  it("shows a tool its own account's home, and no other account's key, session or login", async () => {
    const env: Record<string, string | undefined> = { ...process.env, NODE_OPTIONS: undefined };
    addedAccountEnvironment(env, own);
    env[API_KEY_ENV] = "synthetic-key-own";
    const box = launchBox({ command: process.execPath, allowEnv: [API_KEY_ENV], instanceHome: commandCodeHome(own), hide: outsideLoginPaths(), boxOnly: true }, []);
    const login = join(home, ".commandcode");
    const args = ["-e", TOOL, home, join(DATA_DIR, "providers", "command-code"), join(home, "project.txt"), join(commandCodeHome(own), "session.json"),
      join(login, "auth.json"), join(login, "auth.staging.json"), kept, join(commandCodeHome(sibling), "session.json"), join(commandCodeHome(sibling), "..", "account.json")];
    const wrapped = boxedSpawn({ command: process.execPath, args }, { cwd, env, box }, "bot")!;
    const out = await new Promise<string>((resolve) => {
      const child = spawn(wrapped.command, wrapped.args, { env: wrapped.env, stdio: ["ignore", "pipe", "inherit", ...wrapped.extraFds] });
      for (const fd of wrapped.extraFds) try { closeSync(fd); } catch {}
      let text = "";
      child.stdout?.on("data", (chunk) => { text += chunk; });
      child.once("close", () => { wrapped.release(); resolve(text); });
    });
    const seen = JSON.parse(out) as { home: string; key: string; read: string[] };
    expect(seen).toMatchObject({ home: commandCodeHome(own), key: "synthetic-key-own" });
    expect(seen.read).toEqual(expect.arrayContaining(["the-project", "session-of-synthetic-key-own"]));
    const all = seen.read.join("\n");
    for (const secret of ["outside-login", "linked-login", "synthetic-key-sibling", "generation"]) expect(all, secret).not.toContain(secret);
    expect(readFileSync(join(commandCodeHome(own), "new.json"), "utf8")).toBe("written");
    expect(readFileSync(join(login, "auth.json"), "utf8"), "the login outside Seira stays as it was").toBe("outside-login");
  }, 60_000);

  it("is not started at all without a box", async () => {
    await botBox.stop();
    expect(() => boxedSpawn({ command: process.execPath, args: [] }, { cwd, env: {}, box: { required: true } }, "bot")).toThrow("protected box");
  });
});
