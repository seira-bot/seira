// Antigravity reports a rejected MCP handshake as a session error. Its message identifies the server by name.
const MCP_INITIALIZATION = /^(?:Internal error: )?The MCP server '([a-z][a-z0-9_-]{0,31})' failed to initialize:/u;

export function antigravityFailedMcpServer(error: unknown): string | undefined {
  if (!(error instanceof Error) || (error as { code?: unknown }).code !== -32603) return undefined;
  return MCP_INITIALIZATION.exec(error.message)?.[1];
}
