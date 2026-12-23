import { macAppStore, STORE_INSTALL_REFUSAL, STORE_SERVICE_REFUSAL } from "../mac-app-store.ts";
import { PASS, type RouteHandler } from "./table.ts";

const hostRoutes = [
  /^\/api\/(?:setup-import|share-computer)(?:\/|$)/,
  /^\/api\/(?:cli-test|cli-candidates|browser-engine|browser-sites|local-computer|computers\/vps|shared-computers|desktop\/shared-computer-control|updates\/server)(?:\/|$)/,
  /^\/api\/bots\/[^/]+\/(?:computer|local-computer|browser|mcp-servers)(?:\/|$)/,
  /^\/api\/instances\/(?:[^/]+\/)?(?:install|claude-update|claude-endpoint|claude-bedrock|codex-endpoint|chatgpt-accounts|claude-accounts|antigravity-accounts|command-code-accounts|leftover-files)(?:\/|$)/,
  /^\/api\/internal\/(?:vm-exec|browser|computer|computer-control|shared-computers|mcp-servers|mcp-http)(?:\/|$)/,
  /^\/api\/mcp\/servers(?:\/|$)/,
];

export const macAppStoreRoutes: RouteHandler = async ({ method, path, req, res, json }) => {
  if (!macAppStore()) return PASS;
  if (/^\/api\/(?:bug-reports|internal\/devs)(?:\/|$)/.test(path)) {
    req.resume();
    return json(res, 403, { error: "Bug reports are unavailable in this edition." });
  }
  if (method === "GET" && path === "/api/mcp/servers") return json(res, 200, { servers: [] });
  if (/^\/api\/(?:instances\/ollama|call\/voice-preview|live\/(?:session|relay|settings)|tts\/(?:voices\/add|speak|transcribe)|images\/(?:test|openrouter-models))(?:\/|$)/.test(path)) {
    req.resume();
    return json(res, 403, { error: STORE_SERVICE_REFUSAL });
  }
  if (!hostRoutes.some(route => route.test(path))) return PASS;
  req.resume();
  return json(res, 403, { error: STORE_INSTALL_REFUSAL });
};
