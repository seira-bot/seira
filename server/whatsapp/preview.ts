/** WhatsApp native stays hidden until its release checks pass: it needs SEIRA_WHATSAPP_PREVIEW=1. */
export function whatsappPreviewEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.SEIRA_WHATSAPP_PREVIEW === "1";
}
