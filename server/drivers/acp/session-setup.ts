import { RESERVED_MCP_NAMES } from "../../../shared/mcp-name.ts";
import { OWN_APPS_SERVER } from "../../../shared/own-apps.ts";
import { mcpReconnectLine, retryBrokeredMcp } from "../../bot-box/broker-mcp.ts";
import type { McpServerSpec, SendTurnInput } from "../../contracts.ts";
import { mcpStartupReports } from "../../mcp-startup-reports.ts";
import { SPAWNED_PROXIES } from "../../proxy-paths.ts";
import { leftSessionNotice, rebuiltSessionNotice } from "../../resume-recovery.ts";
import { conversationLanguage } from "../../server-lines.ts";
import type { AcpSession } from "./turn-state.ts";
import type { AcpMcpServer } from "../turn-mcp.ts";
import type { AcpDriverHooks } from "./driver-hooks.ts";
import type { AcpFailureSupport } from "./failure-words.ts";
import { acpMissingSession } from "./rpc-error.ts";

type SetupMethod = "session/new" | "session/load" | "session/resume";
type SetupParams = Record<string, unknown> & { mcpServers: AcpMcpServer[] };

/** An earlier session that exists, but that this turn must not go on with. */
export class SessionNotForThisTurn extends Error {}

interface SessionSetup {
  request(method: string, params: unknown, timeout: number, receive?: (result: any) => void): Promise<unknown>;
  support: AcpFailureSupport & Pick<AcpDriverHooks, "acceptSession">;
  custom?: Record<string, McpServerSpec>;
  key: string;
  getSession?(): AcpSession;
  canRetry(): boolean;
}

function collectFailures(session: AcpSession) {
  const names = session.mcpReports?.collect() ?? [];
  if (names.length) session.sessionKey = null;
  return names;
}

export function mcpStartupNotice(session: AcpSession, turn: SendTurnInput) {
  const names = collectFailures(session);
  if (session.sessionKey === null) session.mcpReports?.close();
  if (!names.length) return;
  if (turn.botId) retryBrokeredMcp({ botId: turn.botId, threadId: turn.threadId }, names);
  return mcpReconnectLine(names, conversationLanguage(turn.threadId));
}

export function acpSessionSetup({ request, support, custom, key, getSession, canRetry }: SessionSetup) {
  const failed: string[] = [];
  let left = false;

  function customUrl(name: string) {
    const server = custom && Object.hasOwn(custom, name) ? custom[name] : undefined;
    return server && "url" in server && name !== OWN_APPS_SERVER && !RESERVED_MCP_NAMES.has(name);
  }

  function reportStartup(server: AcpMcpServer, reports: ReturnType<typeof mcpStartupReports>): AcpMcpServer {
    if (!("command" in server) || !customUrl(server.name)) return server;
    if (server.args[0] !== SPAWNED_PROXIES.mcpRemote && server.args[0] !== SPAWNED_PROXIES.mcpGate) return server;
    const marker = reports.marker(server.name);
    return marker ? { ...server, env: [...server.env, marker] } : server;
  }

  function started(session: AcpSession) {
    const names = [...new Set([...failed, ...collectFailures(session)])];
    return names.length ? { mcpFailed: names } : {};
  }

  async function open(method: SetupMethod, params: SetupParams, timeout: number, receive: (result: any) => void) {
    const deadline = performance.now() + timeout;
    if (getSession && typeof params.sessionId === "string") {
      left = false;
      const more = await support.acceptSession?.({ sessionId: params.sessionId, cwd: String(params.cwd) }, getSession().env,
        (name, asked) => request(name, asked, Math.max(1, Math.ceil(deadline - performance.now()))));
      params = { ...params, ...more };
    }
    if (support.failedMcpServer && getSession) {
      const session = getSession();
      session.mcpReports?.close();
      session.sessionKey = null;
      const reports = mcpStartupReports(session.env.GEMINI_HOME);
      session.mcpReports = reports;
      params = { ...params, mcpServers: params.mcpServers.map((server) => reportStartup(server, reports)) };
    }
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
    left = error instanceof SessionNotForThisTurn;
    if (failed.length || support.failedMcpServer?.(error)) return false;
    const code = support.classifyError?.(error);
    if (code === "invalid_credentials" || code === "inactive_subscription") return false;
    return (error as { code?: unknown } | null)?.code !== -32602 || acpMissingSession(error, cursor);
  }

  return {
    open, canRebuild, failed, started,
    rebuiltNotice: (engine: string) => (left ? leftSessionNotice : rebuiltSessionNotice)(engine),
    // A reduced session must never satisfy the next turn's full server selection.
    get sessionKey() { return failed.length ? null : key; },
  };
}
