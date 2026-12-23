/** What decides how an engine reaches its address and whom it trusts there (Claude Code 2.1.357, codex-cli 0.167). */
const NETWORK_KEYS = new Set([
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "NODE_USE_ENV_PROXY", "GLOBAL_AGENT_HTTP_PROXY", "GLOBAL_AGENT_HTTPS_PROXY",
  "CLAUDE_CODE_HTTP_PROXY", "CLAUDE_CODE_HTTPS_PROXY", "CLAUDE_CODE_HOST_SOCKS_PROXY_PORT", "CLAUDE_CODE_ENABLE_PROXY_AUTH_HELPER", "ANTHROPIC_UNIX_SOCKET",
  "NODE_OPTIONS", "NODE_EXTRA_CA_CERTS", "NODE_TLS_REJECT_UNAUTHORIZED", "NODE_USE_SYSTEM_CA", "SSL_CERT_FILE", "SSL_CERT_DIR", "CODEX_CA_CERTIFICATE",
  "CLAUDE_CODE_CERT_STORE", "CLAUDE_CODE_CLIENT_CERT", "CLAUDE_CODE_CLIENT_KEY", "CLAUDE_CODE_CLIENT_KEY_PASSPHRASE",
]);

/** The variables of `env` that choose a network route, sorted. Security: a proxy address can hold a password. */
export function networkRoute(env: Record<string, string | undefined>): Array<[string, string]> {
  // The engines read a lower-case proxy variable too, and Windows ignores case in every name.
  return Object.entries(env).filter((entry): entry is [string, string] => Boolean(entry[1]) && NETWORK_KEYS.has(entry[0].toUpperCase())).sort(([one], [two]) => (one < two ? -1 : 1));
}
