import { describe, expect, it, vi } from "vitest";
import { antigravityFailedMcpServer } from "../antigravity-mcp.ts";
import { acpRpcError } from "./rpc-error.ts";
import { acpSessionSetup } from "./session-setup.ts";

const method = "session/resume";
const failure = (name: string) => `The MCP server '${name}' failed to initialize: calling "initialize": HTTP 403.`;
const errorFor = (name: string) => acpRpcError({ code: -32603, message: failure(name) }, method);
const remote = { type: "http" as const, url: "https://example.com/mcp", headers: {} };
const command = { command: "tool", args: [], env: {} };
const servers = ["agents", "first", "second", "local", "own_apps"].map((name) => ({ name, command: "node", args: [], env: [] }));
const params = { sessionId: "original", mcpServers: servers };

function setup(errors: Error[], canRetry = true, enabled = true) {
  const request = vi.fn(async () => { if (errors.length) throw errors.shift(); });
  const session = acpSessionSetup({
    request, key: "full", canRetry: () => canRetry, support: enabled ? { failedMcpServer: antigravityFailedMcpServer } : {},
    custom: { first: remote, second: remote, local: command, agents: remote, own_apps: remote, unselected: remote },
  });
  return { request, session, resume: () => session.open(method, params, 5000, vi.fn()) };
}

describe("ACP session setup", () => {
  it("removes each rejected URL once and keeps the original selection", async () => {
    const wrapped = acpRpcError({ code: -32603, message: "Internal error", data: { details: failure("second") } }, method);
    const { request, session, resume } = setup([errorFor("first"), wrapped]);
    await resume();
    expect(session.failed).toEqual(["first", "second"]);
    expect(session.sessionKey).toBeNull();
    expect(servers.map(({ name }) => name)).toEqual(["agents", "first", "second", "local", "own_apps"]);
    expect(request).toHaveBeenCalledTimes(3);
    expect(request).toHaveBeenLastCalledWith(method, { ...params, mcpServers: [servers[0], servers[3], servers[4]] }, expect.any(Number), expect.any(Function));
  });

  it.each(["agents", "own_apps", "local", "unknown", "unselected", "__proto__"])("never removes %s", async (name) => {
    const error = errorFor(name);
    const { request, session, resume } = setup([error]);
    await expect(resume()).rejects.toBe(error);
    expect(request).toHaveBeenCalledTimes(1);
    expect(session.failed).toEqual([]);
    expect(session.sessionKey).toBe("full");
  });

  it("stops when the provider names an already absent server and does not replay history", async () => {
    const again = errorFor("first");
    const { request, session, resume } = setup([errorFor("first"), again]);
    await expect(resume()).rejects.toBe(again);
    expect(request).toHaveBeenCalledTimes(2);
    expect(session.canRebuild(again, "original")).toBe(false);
  });

  it.each([
    { code: -32000, message: failure("first") },
    { code: -32602, message: failure("first") },
    { code: -32603, message: "Authentication required: " + failure("first") },
    { code: -32603, message: "The MCP server 'first' failed to call a tool: HTTP 403." },
    { code: -32603, message: "HTTP 403" },
  ])("leaves other errors intact ($code, $message)", async (value) => {
    const error = acpRpcError(value, method);
    const { request, resume } = setup([error]);
    await expect(resume()).rejects.toBe(error);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each([[false, true], [true, false]])("respects cancellation and provider opt-in (%s, %s)", async (retry, enabled) => {
    const error = errorFor("first");
    const { request, resume } = setup([error], retry, enabled);
    await expect(resume()).rejects.toBe(error);
    expect(request).toHaveBeenCalledTimes(1);
  });
});
