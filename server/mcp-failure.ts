// The words a person reads when a step on one of their MCP servers fails: which server, why, and what to do. Only failures
// worded by an MCP client or by this server's own proxies are recognised. A tool's own error ("thread not found") is that
// tool's answer rather than the server failing: mcpFailureKind has no kind for it. When the step shows the tool itself
// answered, the line says so, so a person can tell it from a connection failure. A failure the engine or Seira made before
// the tool ran (no such tool, a refused permission, a blocking hook) gets no such line: the tool never answered.
import { serverLine, type ServerLineKey } from "./server-lines.ts";

export type McpFailureKind = "sign-in" | "refused" | "not-found" | "timeout" | "cant-connect";

const KIND_LINE: Readonly<Record<McpFailureKind, ServerLineKey>> = {
  "sign-in": "server.mcp.problem.signIn",
  refused: "server.mcp.problem.refused",
  "not-found": "server.mcp.problem.notFound",
  timeout: "server.mcp.problem.timeout",
  "cant-connect": "server.mcp.problem.cantConnect",
};

const NAMED = String.raw`(?:The )?MCP server "[^"]+"`;
const FAILURES: ReadonlyArray<readonly [RegExp, McpFailureKind]> = [
  // The credential broker's own answers (bot-box/broker-mcp-refusal.ts).
  [new RegExp(`^${NAMED} needs a sign-in\\b`), "sign-in"],
  [new RegExp(`^${NAMED} refused the sign-in or key\\b`), "refused"],
  // Claude Code's words for a server it can't use.
  [new RegExp(`^${NAMED} needs (?:authentication|additional permissions)\\b`), "sign-in"],
  [new RegExp(`^${NAMED} rejected\\b`), "refused"],
  [new RegExp(`^${NAMED} (?:is not connected|session expired)\\b`), "cant-connect"],
  [/^Dynamic Client Registration rejected\b/, "sign-in"],
  [/^HTTP 401 dialing /, "sign-in"],
  [/^HTTP 403 dialing /, "refused"],
  [/^HTTP 404 dialing /, "not-found"],
  [/^HTTP (?:408|504) dialing /, "timeout"],
  // Any other "<cause> dialing <address>": Claude Code hides the cause when the address holds a token.
  [/^\S+(?: \d{3})? dialing /, "cant-connect"],
  [/^(?:ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH)\b/, "cant-connect"],
  [/^ETIMEDOUT\b/, "timeout"],
  // The remote proxy's words (mcp-remote-proxy.ts) and the MCP SDK's.
  [/^This MCP server refused (?:its credentials|the request)\b/, "refused"],
  [/^This MCP server's address was not found\b/, "not-found"],
  [/^Could not reach this MCP server\b/, "cant-connect"],
  [/^Request timed out\b/, "timeout"],
  [/^Connection closed\b/, "cant-connect"],
  // The chat runtime's MCP client (drivers/chat-mcp-tools.ts).
  [/^MCP (?:request|startup) timed out\b/, "timeout"],
  [/^MCP (?:server could not start|server exited|server input closed|session closed)\b/, "cant-connect"],
];

/** What the engine said, out of the JSON a step's output may be: the chat runtime's `{ ok, result }`, or MCP's own content list. */
function reportedText(output: string): string {
  try {
    const parsed = JSON.parse(output) as { result?: unknown } | Array<{ text?: unknown }>;
    const text = Array.isArray(parsed) ? parsed[0]?.text : parsed?.result;
    return typeof text === "string" ? text : output;
  } catch {
    return output;
  }
}

/** Why an MCP step failed, from the first line of what the engine reported; null when it is the tool's own error. */
export function mcpFailureKind(output: string): McpFailureKind | null {
  const first = reportedText(output).replace(/^\s*<tool_use_error>\s*/, "").split("\n", 1)[0]!.trim().replace(/^(?:Error: )?(?:MCP error -?\d+: )/, "");
  return FAILURES.find(([pattern]) => pattern.test(first))?.[1] ?? null;
}

/** The configured MCP server a step's tool belongs to, as each engine spells it: after `mcp__` with two underscores before
 * the tool (Claude Code), two underscores alone (ACP), one (the chat runtime, Pi), or a dot. The longest name that fits wins.
 * `strict` drops the one-underscore spelling: `web_search` can be a built-in tool when a server is named `web`. */
export function mcpServerOfTool(tool: string, servers: readonly string[], strict = false): string | undefined {
  const name = tool.toLowerCase();
  return [...servers].sort((a, b) => b.length - a.length).find((server) => {
    const own = server.toLowerCase(), flat = own.replace(/[^a-z0-9_]+/g, "_");
    if (strict) return name.startsWith(`mcp__${own}__`) || name.startsWith(`${own}__`) || name.startsWith(`${own}.`) || name.startsWith(`${flat}__`);
    return name.startsWith(`mcp__${own}__`) || name.startsWith(`${own}__`) || name.startsWith(`${own}.`) || name.startsWith(`${flat}_`);
  });
}

// What the engine or Seira says when the tool never ran: the first line of the step's output.
const BEFORE_THE_TOOL: readonly RegExp[] = [
  /^(?:Error: )?No such tool available\b/i,
  /^The user doesn't want to proceed with this tool use\b/i,
  /^Permission to use .* has been denied\b/i,
  /^(?:Claude )?requested permissions? to use .* but you haven't granted it yet\b/i,
  /^(?:PreToolUse|PostToolUse)\b.*\bhook\b/i,
];

/** Whether the step shows that the tool itself answered. Claude Code wraps its own errors in `<tool_use_error>`, and the
 * texts above come from the engine or from Seira before the tool runs; none of these is the tool's answer. */
function toolAnswered(output: string): boolean {
  const text = reportedText(output).trim();
  if (text.startsWith("<tool_use_error>")) return false;
  const first = text.split("\n", 1)[0]!.trim().replace(/^(?:Error: )?(?:MCP error -?\d+: )/, "");
  return !BEFORE_THE_TOOL.some((pattern) => pattern.test(first));
}

/** The tool's own name: the step's tool name without the prefix that names its server. */
function bareToolName(tool: string, server: string): string {
  const own = server.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), flat = server.replace(/[^A-Za-z0-9_]+/g, "_").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return tool.replace(new RegExp(`^(?:mcp__${own}__|${own}__|${own}\\.|${flat}__|${flat}_)`, "i"), "") || tool;
}

/** What the engine ran the server in: the bot's box (its own working folder and files), or the server itself. */
export type McpLaunchPlace = { boxed: boolean };

/** The `problem` line for a finished step: only a failed step on a configured MCP server has one. A recognised failure of
 * the server gets its reason. Another failure gets the tool's-own-error line only when the step shows that the tool answered
 * and its name is spelled in a way that no built-in tool shares; the line also says where the server ran. */
export function mcpToolProblem(tool: string, ok: boolean | undefined, output: string | undefined, servers: readonly string[], language?: string, place?: McpLaunchPlace): { problem?: string } {
  if (ok !== false || !output) return {};
  const server = mcpServerOfTool(tool, servers);
  if (!server) return {};
  const kind = mcpFailureKind(output);
  if (kind) return { problem: serverLine(language, KIND_LINE[kind], { name: server }) };
  const own = mcpServerOfTool(tool, servers, true);
  if (!own || !toolAnswered(output)) return {};
  return { problem: serverLine(language, place?.boxed ? "server.mcp.problem.toolErrorBox" : "server.mcp.problem.toolError", { name: own, tool: bareToolName(tool, own) }) };
}
