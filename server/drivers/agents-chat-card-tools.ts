// The tools that put something the person sees into the chat: widgets, pages shown inline, whiteboards, documents, and pages published to a link.
import { APP_TOOL_DEFINITIONS } from "./agents-app-tools.ts";
import { DOCUMENT_TOOL_DEFINITION } from "./agents-document-tool.ts";
import { SHEET_TOOL_DEFINITION } from "./agents-sheet-tool.ts";
import { PAGE_TOOL_DEFINITIONS } from "./agents-pages-tools.ts";
import { WHITEBOARD_TOOL_DEFINITION } from "./agents-whiteboard-tool.ts";
import { WIDGET_TOOL_DEFINITIONS } from "./agents-widget-tools.ts";

export const CHAT_CARD_TOOL_DEFINITIONS = [...WIDGET_TOOL_DEFINITIONS, ...APP_TOOL_DEFINITIONS, WHITEBOARD_TOOL_DEFINITION, DOCUMENT_TOOL_DEFINITION, SHEET_TOOL_DEFINITION, ...PAGE_TOOL_DEFINITIONS];
