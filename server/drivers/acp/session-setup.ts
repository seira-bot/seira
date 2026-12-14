import { RESERVED_MCP_NAMES } from "../../../shared/mcp-name.ts";
import { OWN_APPS_SERVER } from "../../../shared/own-apps.ts";
import type { McpServerSpec } from "../../contracts.ts";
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
  canRetry(): boolean;
}

export function acpSessionSetup({ request, support, custom, key, canRetry }: SessionSetup) {
  const failed: string[] = [];

  async function open(method: SetupMethod, params: SetupParams, timeout: number, receive: (result: any) => void) {
    const deadline = performance.now() + timeout;
    let remaining = timeout;
    for (;;) {
      try {
        await request(method, params, remaining, receive);
        return;
      } catch (error) {
        const name = support.failedMcpServer?.(error);
        const server = name && custom && Object.hasOwn(custom, name) ? custom[name] : undefined;
        // A provider error can only remove a mounted URL server. Never rebuild the list from unfiltered settings.
        if (!name || !server || !("url" in server) || name === OWN_APPS_SERVER || RESERVED_MCP_NAMES.has(name)) throw error;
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
    open, canRebuild, failed,
    // A reduced session must never satisfy the next turn's full server selection.
    get sessionKey() { return failed.length ? null : key; },
  };
}
