export const WHATSAPP_AGENT_DEFAULT_URL = "https://api.whatsapp.com/agent/v1";

/** WhatsApp Agents stay hidden until their release checks pass: they need SEIRA_WHATSAPP_AGENT_PREVIEW=1. */
export function whatsappAgentPreviewEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.SEIRA_WHATSAPP_AGENT_PREVIEW === "1";
}

const isLoopbackHost = (hostname: string): boolean =>
  hostname === "localhost" || hostname === "[::1]" || hostname === "::1" || /^127(?:\.\d{1,3}){3}$/.test(hostname);

/** The key goes only to https, or to a loopback fake over http. */
export function whatsappAgentBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.SEIRA_WHATSAPP_AGENT_URL?.trim();
  if (!raw) return WHATSAPP_AGENT_DEFAULT_URL;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return WHATSAPP_AGENT_DEFAULT_URL;
  }
  if (url.username || url.password) return WHATSAPP_AGENT_DEFAULT_URL;
  const allowed = url.protocol === "https:" || (url.protocol === "http:" && isLoopbackHost(url.hostname));
  if (!allowed) return WHATSAPP_AGENT_DEFAULT_URL;
  return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
}
