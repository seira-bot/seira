// How many bytes of the agents catalog a real Codex binary puts in its first model request, per launch mode and model.
// Synthetic only: a loopback Responses endpoint and a stdio MCP server that lists a golden catalog. No login, no inference.
// PROBE_CODEX=/path/to/codex node --experimental-strip-types scripts/verify-codex-catalog.mjs [model ...]
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const codex = process.env.PROBE_CODEX ?? "codex";
const models = process.argv.slice(2).length ? process.argv.slice(2) : ["gpt-5.6-sol", "gpt-5.5", "gpt-5.4-mini"];
// Codex refuses to set up its helper links under the system temporary folder, so the homes go under the probe's own root.
const root = mkdtempSync(join(process.env.PROBE_ROOT ?? tmpdir(), "seira-codex-catalog-"));
process.env.SEIRA_DATA_DIR = join(root, "seira");
const { chatgptPlanCodexArgs } = await import("../server/drivers/codex-plan-token.ts");
const { endpointCodexArgs } = await import("../server/drivers/codex-endpoint-config.ts");
const { codexToolSurfaceArgs } = await import("../server/drivers/codex-tool-surface.ts");
const golden = (name) => join(repo, "server/drivers/agents-catalog-goldens", name);

const mcpServer = join(root, "golden-mcp.mjs");
writeFileSync(mcpServer, `import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
const tools = JSON.parse(readFileSync(process.argv[2], "utf8")).tools;
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.id === undefined) return;
  if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: m.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "agents", version: "fixture" } } });
  else if (m.method === "tools/list") send({ jsonrpc: "2.0", id: m.id, result: { tools } });
  else send({ jsonrpc: "2.0", id: m.id, result: {} });
});
`);

let captures = [];
const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  let raw = Buffer.concat(chunks);
  const encoding = req.headers["content-encoding"];
  if (encoding === "zstd") raw = zlib.zstdDecompressSync(raw);
  else if (encoding === "gzip") raw = zlib.gunzipSync(raw);
  if (req.method !== "POST" || !req.url.endsWith("/responses")) { res.writeHead(404).end(); return; }
  captures.push(JSON.parse(raw.toString("utf8")));
  const item = { id: `msg_${captures.length}`, type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Fixture reply.", annotations: [] }] };
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const event of [
    { type: "response.created", response: { id: `resp_${captures.length}`, status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: `resp_${captures.length}`, status: "completed", output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
  ]) res.write(`data: ${JSON.stringify(event)}\n\n`);
  res.end();
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const endpoint = `http://127.0.0.1:${server.address().port}/v1`;

/** The request's tool definitions, wherever this Codex version puts them (the top-level list, or an additional_tools input item). */
function toolsOf(body) {
  return [...(body.tools ?? []), ...(body.input ?? []).filter((item) => item.type === "additional_tools").flatMap((item) => item.tools ?? [])];
}

/** Bytes of agents tool definitions: a namespace named for the server, or a tool whose definition carries a catalog name. */
function agentsBytes(tools) {
  const own = (list) => list.flatMap((tool) => tool.type === "namespace"
    ? (/agents/.test(tool.name ?? "") ? [tool] : own(tool.tools ?? []))
    : (JSON.stringify(tool).includes("tool_result_read") || /mcp__agents/.test(tool.name ?? "") ? [tool] : []));
  const found = own(tools);
  return found.length ? JSON.stringify(found).length : 0;
}

async function firstRequest(label, model, args, provider, env, catalog) {
  captures = [];
  const home = join(root, `${label}-${model}`);
  const cwd = join(home, "work");
  mkdirSync(cwd, { recursive: true });
  if (env.authJson) writeFileSync(join(home, "auth.json"), env.authJson);
  const mount = ["-c", `mcp_servers.agents.command=${JSON.stringify(process.execPath)}`,
    "-c", `mcp_servers.agents.args=[${JSON.stringify(mcpServer)}, ${JSON.stringify(golden(catalog))}]`];
  const child = spawn(codex, ["app-server", ...args, ...codexToolSurfaceArgs(), ...mount], {
    env: { PATH: process.env.PATH, HOME: home, CODEX_HOME: home, ...env.vars }, stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-2000); });
  let sequence = 0, completed;
  const pending = new Map();
  createInterface({ input: child.stdout }).on("line", (line) => {
    let message; try { message = JSON.parse(line); } catch { return; }
    const waiter = pending.get(message.id);
    if (waiter && (message.result !== undefined || message.error)) {
      pending.delete(message.id);
      if (message.error) waiter.reject(Error(JSON.stringify(message.error))); else waiter.resolve(message.result);
    } else if (message.method === "turn/completed") completed?.();
  });
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = ++sequence;
    pending.set(id, { resolve, reject });
    child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
  try {
    await rpc("initialize", { clientInfo: { name: "seira", title: "Seira", version: "fixture" } });
    child.stdin.write(JSON.stringify({ method: "initialized" }) + "\n");
    const started = await rpc("thread/start", { model, ...(provider ? { modelProvider: provider } : {}), cwd, approvalPolicy: "never", sandbox: "read-only" });
    const done = new Promise((resolve) => { completed = resolve; });
    await rpc("turn/start", { threadId: started.thread.id, input: [{ type: "text", text: "Reply with the fixture greeting." }] });
    await done;
  } catch (error) {
    throw new Error(`${label} ${model}: ${error.message}\n${stderr}`);
  } finally {
    clearTimeout(timer);
    child.kill("SIGTERM");
    if (child.exitCode === null) await once(child, "exit");
  }
  const body = captures[0];
  const text = JSON.stringify(body);
  return {
    requestBytes: text.length,
    agentsBytes: agentsBytes(toolsOf(body)),
    listed: text.includes("tool_result_read"),
    toolSearch: toolsOf(body).some((tool) => tool.type === "tool_search"),
  };
}

const modes = [
  ["ChatGPT plan", () => [...chatgptPlanCodexArgs(), "-c", `model_providers.openai_chatgpt_plan.base_url=${JSON.stringify(endpoint)}`], "openai_chatgpt_plan", { vars: { SEIRA_CHATGPT_TOKEN: "synthetic" } }],
  ["Direct API", (model) => endpointCodexArgs({ url: endpoint, models: [model] }), "seira_endpoint", { vars: { SEIRA_CODEX_API_KEY: "synthetic" } }],
  ["Own API key", () => ["-c", `openai_base_url=${JSON.stringify(endpoint)}`], null, { vars: {}, authJson: JSON.stringify({ OPENAI_API_KEY: "sk-synthetic" }) }],
];
const rows = [];
try {
  for (const model of models) {
    for (const [mode, args, provider, env] of modes) {
      const full = await firstRequest(mode.replace(/\W+/g, "-"), model, args(model), provider, env, "full.tools-list.json");
      const bridged = await firstRequest(`${mode.replace(/\W+/g, "-")}-bridged`, model, args(model), provider, env, "bridged.tools-list.json");
      rows.push({ model, mode, fullAgentsBytes: full.agentsBytes, bridgedAgentsBytes: bridged.agentsBytes, listed: full.listed, toolSearch: full.toolSearch, fullRequestBytes: full.requestBytes, bridgedRequestBytes: bridged.requestBytes });
    }
  }
  const version = await new Promise((resolve) => {
    const child = spawn(codex, ["--version"], { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.on("close", () => resolve(out.trim()));
  });
  console.log(JSON.stringify({ codex: version, rows }, null, 1));
} finally {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  rmSync(root, { recursive: true, force: true });
}
