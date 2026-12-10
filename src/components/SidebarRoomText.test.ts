import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { AdvancedRoomText } from "./SidebarAdvancedRows";
import { SimpleRoomText } from "./SidebarSimpleRoom";

const rooms = [
  { mode: "Simple", draw: (props: Record<string, unknown>) => renderToStaticMarkup(createElement(SimpleRoomText, props as never)) },
  { mode: "Advanced", draw: (props: Record<string, unknown>) => renderToStaticMarkup(createElement(AdvancedRoomText, props as never)) },
];

describe.each(rooms)("a $mode room row", ({ draw }) => {
  const html = draw({ name: "Launch room", unread: false, time: "10:42", preview: "Ada: Here is the plan.", expanded: false });

  it("keeps the room name at its full width and lets the time shrink first", () => {
    expect(html).toMatch(/<span class="max-w-full shrink-0 truncate[^"]*">Launch room<\/span>/);
    expect(html).toMatch(/<span data-room-time="" class="min-w-0 shrink overflow-hidden whitespace-nowrap[^"]*">10:42<\/span>/);
  });

  it("shows the preview line it is given", () => {
    expect(html).toContain("Ada: Here is the plan.");
  });
});
