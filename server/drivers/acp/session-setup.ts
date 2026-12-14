import { RESERVED_MCP_NAMES } from "../../../shared/mcp-name.ts";
import { OWN_APPS_SERVER } from "../../../shared/own-apps.ts";
import { mcpReconnectLine, retryBrokeredMcp } from "../../bot-box/broker-mcp.ts";
import type { McpServerSpec, SendTurnInput } from "../../contracts.ts";
import { mcpStartupReports } from "../../mcp-startup-reports.ts";
import { SPAWNED_PROXIES } from "../../proxy-paths.ts";
import { conversationLanguage } from "../../server-lines.ts";
import type { AcpSession } from "./turn-state.ts";
import type { AcpMcpServer } from "../turn-mcp.ts";
import type { AcpFailureSupport } from "./failure-words.ts";
import { acpMissingSession } from "./rpc-error.ts";

type SetupMethod = "session/new" | "session/load" | "session/resume";
type SetupParams = Record<string, unknown> & { mcpServers: AcpMcpServer[] };

interface SessionSetup {
  request(method: SetupMethod, params: SetupParams, timeout: number, receive: (result: any) => void): Promise<unknown>;
  support: AcpFailureSupport;
  custom?: Record<string, McpServerSpec>;
  key: string;
  profile?: string;
  canRetry(): boolean;
}

export function acpSessionSetup({ request, support, custom, key, profile, canRetry }: SessionSetup) {
  const failed: string[] = [];
  const reports = mcpStartupReports(support.failedMcpServer ? profile : undefined);

  function customUrl(name: string) {
    const server = custom && Object.hasOwn(custom, name) ? custom[name] : undefined;
    return server && "url" in server && name !== OWN_APPS_SERVER && !RESERVED_MCP_NAMES.has(name);
  }

  function reportStartup(server: AcpMcpServer): AcpMcpServer {
    if (!("command" in server) || !customUrl(server.name)) return server;
    if (server.args[0] !== SPAWNED_PROXIES.mcpRemote && server.args[0] !== SPAWNED_PROXIES.mcpGate) return server;
    const marker = reports.marker(server.name);
    return marker ? { ...server, env: [...server.env, marker] } : server;
  }

  function newlyFailed(session: AcpSession) {
    const names = reports.collect().filter((name) => !failed.includes(name));
    if (names.length) {
      session.sessionKey = null;
      failed.push(...names);
    }
    return names;
  }

  function started(session: AcpSession) {
    newlyFailed(session);
    return failed.length ? { mcpFailed: [...failed] } : {};
  }

  function promptNotice(session: AcpSession, turn: SendTurnInput) {
    const names = newlyFailed(session);
    if (!names.length) return;
    if (turn.botId) retryBrokeredMcp({ botId: turn.botId, threadId: turn.threadId }, names);
    return mcpReconnectLine(names, conversationLanguage(turn.threadId));
  }

  async function open(method: SetupMethod, params: SetupParams, timeout: number, receive: (result: any) => void) {
    const deadline = performance.now() + timeout;
    if (support.failedMcpServer) params = { ...params, mcpServers: params.mcpServers.map(reportStartup) };
    let remaining = timeout;
    for (;;) {
      try {
        await request(method, params, remaining, receive);
        return;
      } catch (error) {
        const name = support.failedMcpServer?.(error);
        // A provider error can only remove a mounted URL server. Never rebuild the list from unfiltered settings.
        if (!name || !customUrl(name)) throw error;
        const kept = params.mcpServers.filter((server) => server.name !== name);
        remaining = Math.ceil(deadline - performance.now());
        if (kept.length === params.mcpServers.length || remaining <= 0 || !canRetry()) throw error;
        failed.push(name);
        params = { ...params, mcpServers: kept };
      }
    }
  }

  function canRebuild(error: unknown, cursor: string): boolean {
    if (failed.length || support.failedMcpServer?.(error)) return false;
    const code = support.classifyError?.(error);
    if (code === "invalid_credentials" || code === "inactive_subscription") return false;
    return (error as { code?: unknown } | null)?.code !== -32602 || acpMissingSession(error, cursor);
  }

  return {
    open, canRebuild, failed, started, promptNotice, close: reports.close,
    // A reduced session must never satisfy the next turn's full server selection.
    get sessionKey() { return failed.length ? null : key; },
  };
}
