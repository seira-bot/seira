// The agents catalog's page tools and the internal route behind each. Shown to every bot: a server signed in to no
// Seira account answers with the sentence asking the person to sign in.
import type { ToolCallContext, ToolCallResult } from "./agents-call.ts";
import type { Json } from "./agents-client.ts";

const PAGE_TOOL_ROUTES: Readonly<Record<string, string>> = { publish_page: "pages/publish", unpublish_page: "pages/unpublish" };
export const PAGE_TOOL_NAMES: ReadonlySet<string> = new Set(Object.keys(PAGE_TOOL_ROUTES));

export async function callPageTool(name: string, args: Json, context: ToolCallContext): Promise<ToolCallResult> {
  const { ok, body } = await context.client.apiResponse(`/api/internal/${PAGE_TOOL_ROUTES[name]}`, { method: "POST", body: JSON.stringify(args) });
  return ok ? { text: String(body.text ?? "Done.") } : { text: String(body.error ?? "Publishing failed. Try again shortly."), isError: true };
}

const PAGE_ID = { type: "string", pattern: "^[a-z0-9]{20,63}$", description: "The page's id, the first part of its link." };

export const PAGE_TOOL_DEFINITIONS = [
  {
    name: "publish_page",
    description:
      "Publish to a public link, only when the person asks: a page you made (an .html file or a folder with index.html, static files and data, up to 5 MB), or a read-only copy of this chat's document or sheet. The same path or page_id updates that link. Never publish secrets or personal details the person didn't ask to share. Data dashboard: follow the data-dashboards skill.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        path: { type: "string", description: "File or folder in your working folder, or a document_id or sheet_id." },
        title: { type: "string", maxLength: 200, description: "A short name for the page." },
        page_id: PAGE_ID,
        live: { type: "boolean", description: "True republishes it when its folder changes; open copies reload." },
      },
      required: ["path", "title"],
    },
  },
  {
    name: "unpublish_page",
    description: "Take a published page down when the person asks; its link stops working. Pass page_id, or the path you published.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { page_id: PAGE_ID, path: { type: "string" } },
    },
  },
];
