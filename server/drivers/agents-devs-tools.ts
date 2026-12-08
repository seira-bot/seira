// The agents catalog's report_bug tool: a person's message that tags @devs, or that asks the bot to report a problem
// to the Seira team, is a bug report for the Seira team, and the bot answering it writes the summary in its draft. The person reads the draft and sends it themselves.
import type { ToolCallContext, ToolCallResult } from "./agents-call.ts";
import type { Json } from "./agents-client.ts";

export const DEVS_TOOL_NAMES: ReadonlySet<string> = new Set(["report_bug"]);
export const DEVS_REPORT_PATH = "/api/internal/devs/report";

export async function callDevsTool(_name: string, args: Json, context: ToolCallContext): Promise<ToolCallResult> {
  const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
  const answered = text(args.answer);
  const wentWrong = text(args.went_wrong);
  if (!answered && !wentWrong) return { text: "report_bug needs went_wrong: what the person says went wrong.", isError: true };
  const kind = text(args.kind);
  const about = Array.isArray(args.about_bots) ? args.about_bots.map(text).filter(Boolean).slice(0, 4) : [];
  const body = answered ? { answer: answered } : { went_wrong: wentWrong, ...(text(args.you_saw) ? { you_saw: text(args.you_saw) } : {}), ...(text(args.steps) ? { steps: text(args.steps) } : {}),
    ...(kind === "bug" || kind === "feature" ? { kind } : {}), ...(about.length ? { about_bots: about.map((name) => name.slice(0, 100)) } : {}) };
  const { ok, body: answer } = await context.client.apiResponse(DEVS_REPORT_PATH, { method: "POST", body: JSON.stringify(body) });
  return ok ? { text: String(answer.text ?? "Ready for the person to review.") } : { text: String(answer.error ?? "The report could not be written. Try again shortly."), isError: true };
}

export const DEVS_TOOL_DEFINITIONS = [
  {
    name: "report_bug",
    description:
      "Write a draft of the person's bug report for the Seira team (Seira's developers), with the app's diagnostics. Nothing is sent: the person reads the draft and sends it. Use it once per message when the person tags @devs (this tool, not a bot or a room), or asks you to report a problem or open an issue for Seira itself or seira.bot: use it instead of GitHub or another app. Set kind to feature when the person asks for something Seira does not do. Do not write \"feature request\" or \"not a bug\" in went_wrong. No passwords, keys, tokens or file contents. When Seira's note says the Seira team asked the person a question about their report and the message answers it, call it with answer instead of went_wrong: it writes a draft of the answer, and the person reads and sends it.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        went_wrong: { type: "string", maxLength: 2000, description: "What the person says went wrong. Leave it out when you send answer." },
        answer: { type: "string", maxLength: 4000, description: "Only when Seira's note says the Seira team asked the person a question and this message answers it: the person's answer, in their own words. Leave went_wrong out then." },
        you_saw: { type: "string", maxLength: 3000, description: "What you saw here: errors, failed tools, stuck steps, or nothing unusual." },
        steps: { type: "string", maxLength: 2000, description: "Steps to reproduce." },
        kind: { type: "string", enum: ["bug", "feature"], default: "bug", description: "bug: something in Seira does not work. feature: the person asks for something that Seira does not do." },
        about_bots: { type: "array", maxItems: 4, items: { type: "string", maxLength: 100 }, description: "The names of the bots the problem is about, when they are not the bot that answers." },
      },
    },
  },
];
