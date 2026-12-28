// The real box, where it can run (Linux with an unprivileged bubblewrap), with only the bots limited to chosen folders
// boxed: a command server outside those folders does not start for them, and still does for the other bots.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { botBox } from "../bot-box/box.ts";
import { detectBox } from "../bot-box/detect.ts";
import type { AppConfig } from "../config.ts";
import { createMcpServersHost } from "./mcp-servers-host.ts";

const ENV = { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin" };
const detection = detectBox({ env: ENV });

const SERVER = `
process.stdin.setEncoding("utf8");
let rest = "";
process.stdin.on("data", (chunk) => {
  const lines = (rest + chunk).split("\\n");
  rest = lines.pop();
  for (const line of lines.filter(Boolean)) {
    const { id, method } = JSON.parse(line);
    if (id === undefined) continue;
    const result = method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "notes", version: "1" } } : { tools: [{ name: "read" }] };
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
  }
});
`;

describe.skipIf(detection.box !== "bwrap")(`command servers beside a limited bot's box (${detection.box === "bwrap" ? "bubblewrap works here" : `skipped: ${detection.reason}`})`, () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "seira-mcp-box-")));
  const home = join(root, "home"), dataDir = join(home, ".seira"), project = join(home, "project"), script = join(home, "tools", "notes.mjs");
  const limited = { id: "limited", name: "Lia" }, open = { id: "open", name: "Omar" };
  beforeAll(async () => {
    for (const dir of [join(dataDir, "workspaces", limited.id), join(dataDir, "workspaces", open.id), project, join(home, "tools")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(script, SERVER);
    botBox.scopeFolders((botId) => (botId === limited.id ? { limited: true, grants: [{ path: project, write: true }] } : null));
    expect(await botBox.start({ dataDir, home, port: 1, env: ENV, denyEnv: new Set(), log: () => {} })).toMatchObject({ box: "bwrap", scope: "limited" });
  });
  afterAll(async () => { botBox.scopeFolders(null); await botBox.stop(); rmSync(root, { recursive: true, force: true }); });

  it("keeps the server on for the other bots when the first bot's box can't start it", async () => {
    const cfg = { mcpServers: { notes: { command: process.execPath, args: [script], enabled: true } } } as unknown as AppConfig;
    const host = createMcpServersHost({
      dataDir, cfg: () => cfg, persist: () => {}, bots: () => [limited, open], startsServers: () => true, policy: (servers) => servers, tell: () => {},
      boxed: (botId) => (botId ? botBox.boxesBot(botId) : botBox.enabled()),
    });
    host.boot();
    await host.health.settled();
    expect(host.off(limited)).toEqual([{ name: "notes", error: "The server stopped before the MCP handshake finished." }]);
    expect(host.off(open)).toEqual([]);
    expect(Object.keys(host.mounted(open))).toEqual(["notes"]);
    expect(host.mounted(limited)).toEqual({});
  }, 60_000);
});
