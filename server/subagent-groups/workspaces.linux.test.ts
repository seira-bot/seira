// The real box, where it can run (Linux with an unprivileged bubblewrap): what a writer of a group can change.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { BotBox } from "../bot-box/box.ts";
import { detectBox } from "../bot-box/detect.ts";
import { createGroupWorkspaces, type GroupWorkspaces, type OpenWorkspace } from "./workspaces.ts";

const PATH = process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin";
const ENVS = [["every bot", { PATH, SEIRA_BOT_BOX: "1" }], ["only limited bots", { PATH }]] as const;

for (const [name, env] of ENVS) {
  const detection = detectBox({ env });
  describe.skipIf(detection.box !== "bwrap")(`a group's workspaces in a real box for ${name} (${detection.box === "bwrap" ? "bubblewrap works here" : `skipped: ${detection.reason}`})`, () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "seira-group-box-")));
    const home = join(root, "home"), dataDir = join(home, ".seira"), folder = join(home, "project");
    const box = new BotBox();
    let workspaces: GroupWorkspaces;
    beforeAll(async () => {
      for (const dir of [dataDir, join(folder, "api"), join(folder, "form")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(join(folder, "api/a.txt"), "a");
      writeFileSync(join(folder, "form/f.txt"), "f");
      expect((await box.start({ dataDir, home, port: 1, env, denyEnv: new Set(), log: () => {} })).box).toBe("bwrap");
      workspaces = createGroupWorkspaces({ storeDir: join(dataDir, "subagent-groups"), workspacesDir: join(root, "workspaces"), dataDir, box });
      await workspaces.freeze("g", folder);
    });
    afterAll(async () => { await box.stop(); await workspaces.remove("g"); rmSync(root, { recursive: true, force: true }); });

    const write = (path: string) => `(echo x > "${path}") 2>/dev/null && echo "WROTE ${path}" || echo "REFUSED ${path}"`;
    function run(open: OpenWorkspace, script: string): Promise<string> {
      const wrapped = box.wrap({ command: "/bin/sh", args: ["-c", script], cwd: open.cwd, env: { ...env, HOME: home }, folders: open.folders })!;
      return new Promise((resolve) => {
        const child = spawn(wrapped.command, wrapped.args, { env: wrapped.env, stdio: ["ignore", "pipe", "pipe", ...wrapped.extraFds] });
        for (const fd of wrapped.extraFds) try { closeSync(fd); } catch {}
        let out = "";
        child.stdout?.on("data", (chunk) => { out += chunk; });
        child.stderr?.on("data", (chunk) => { out += chunk; });
        child.once("exit", () => { wrapped.release(); resolve(out); });
      });
    }

    it("lets a writer change its paths only, also through links, and never the person's folder or another task's", async () => {
      const task = { id: "one", access: "write" as const, writes: ["api", "new.txt"] };
      const other = await workspaces.openWriter("g", { id: "two", access: "write", writes: ["form"] });
      const open = await workspaces.openWriter("g", task);
      const out = await run(open, [
        write("api/b.txt"), write("new.txt"), write("form/f.txt"), write("top.txt"),
        "ln -s ../form api/l", write("api/l/f.txt"), `ln -s "${folder}" api/p`, write("api/p/api/a.txt"), "rm api/p",
        "mv api/a.txt form/ 2>/dev/null || echo NOT-MOVED", `ln form/f.txt api/h 2>/dev/null || echo NOT-LINKED`,
        write(join(folder, "api/a.txt")), write(join(other.cwd, "form/f.txt")), `ls "${folder}" "${other.cwd}" "${dataDir}/subagent-groups" 2>&1`,
      ].join("; "));
      expect(out.match(/WROTE \S+/g)).toEqual(["WROTE api/b.txt", "WROTE new.txt"]);
      expect(out).toContain("NOT-MOVED");
      expect(out).toContain("NOT-LINKED");
      expect(out.match(/No such file or directory/g)).toHaveLength(3);
      expect((await workspaces.collect("g", task)).changed).toEqual(["api/b.txt", "api/l", "new.txt"]);
      expect(readFileSync(join(folder, "api/a.txt"), "utf8")).toBe("a");
      expect(readFileSync(join(other.cwd, "form/f.txt"), "utf8")).toBe("f");
    }, 60_000);

    it("leaves no writer behind when the server is killed", async () => {
      const open = await workspaces.openWriter("g", { id: "crash", access: "write", writes: ["api"] });
      const wrapped = box.wrap({ command: "/bin/sh", args: ["-c", "while :; do echo x >> api/beat; sleep 0.05; done"], cwd: open.cwd, env: { ...env, HOME: home }, folders: open.folders })!;
      // Stands in for the server: it starts the engine as a process group of its own, as the server does.
      const server = spawn(process.execPath, ["-e", `const { command, args, env, fds } = JSON.parse(process.argv[1]);
        require("node:child_process").spawn(command, args, { env, detached: true, stdio: ["ignore", "ignore", "ignore", ...fds] });
        setInterval(() => {}, 1000);`, JSON.stringify({ command: wrapped.command, args: wrapped.args, env: wrapped.env, fds: wrapped.extraFds.map((_, at) => at + 3) })],
      { stdio: ["ignore", "ignore", "ignore", ...wrapped.extraFds] });
      for (const fd of wrapped.extraFds) try { closeSync(fd); } catch {}
      const beat = () => { try { return readFileSync(join(open.cwd, "api/beat"), "utf8").length; } catch { return 0; } };
      try {
        await vi.waitFor(() => expect(beat()).toBeGreaterThan(4), { timeout: 20_000 });
        server.kill("SIGKILL");
        await once(server, "exit");
        await new Promise((resolve) => setTimeout(resolve, 500));
        const last = beat();
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        expect(beat()).toBe(last);
      } finally { server.kill("SIGKILL"); wrapped.release(); }
    }, 60_000);

    it("lets a reader change nothing", async () => {
      const open = await workspaces.openReader("g", "r", []);
      expect(await run(open, `cat api/a.txt; ${write("api/a.txt")}; ${write("n.txt")}; chmod -R u+w . 2>/dev/null; ${write("api/a.txt")}`)).not.toContain("WROTE");
    }, 60_000);
  });
}
