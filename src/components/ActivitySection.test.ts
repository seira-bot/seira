import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";

import { activityQuery, crossingOf, describeEntry, formatValue, whoLabel, type ActivityEntry } from "@/lib/activity";
import { setLocale } from "@/lib/i18n";
import { ActivityRow } from "./ActivitySection";

afterEach(() => setLocale("en"));

const visibility: ActivityEntry = {
  type: "admin", at: "2026-09-21T09:00:00.000Z", who: "boss@example.test", what: "visibility", action: "visibility.update",
  target: { kind: "bot", id: "b1", name: "Payroll" }, changed: ["visibility"], before: { visibility: "everyone" }, after: { visibility: { people: ["ada@example.test"] } },
};
const approval: ActivityEntry = {
  type: "approval", at: "2026-09-20T11:00:00.000Z", who: "ada@example.test", what: "user-approved", source: "user", bot: "Ops", tool: "Bash", summary: "echo hi", threadId: "t1",
};

describe("activity helpers", () => {
  it("builds the query the list and the CSV share, leaving empty filters out", () => {
    expect(activityQuery({ who: "", what: "all", peer: "", from: "", to: "" })).toBe("");
    expect(activityQuery({ who: " ada ", what: "visibility", peer: "", from: "2026-09-01", to: "2026-09-30" }))
      .toBe("?who=ada&what=visibility&from=2026-09-01&to=2026-09-30");
    expect(activityQuery({ who: "", what: "linked-server", peer: "0123456789abcdef", from: "", to: "" })).toBe("?what=linked-server&peer=0123456789abcdef");
  });

  it("says what happened in the reader's words", () => {
    expect(describeEntry(visibility)).toBe("Changed who can see a bot: Payroll");
    expect(describeEntry(approval)).toBe("Approved: Bash in Ops");
    expect(describeEntry({ ...visibility, action: "future.thing", target: undefined })).toBe("future.thing");
    expect(whoLabel("Command line")).toBe("Command line");
    expect(whoLabel("")).toBe("—");
    expect(formatValue({ people: ["ada@example.test"] })).toBe('{"people":["ada@example.test"]}');
    expect(formatValue(null)).toBe("—");
  });
});

describe("activity row", () => {
  it("shows who did what and offers the changed values", () => {
    const html = renderToStaticMarkup(createElement(ActivityRow, { entry: visibility }));
    expect(html).toContain("boss@example.test");
    expect(html).toContain("Changed who can see a bot: Payroll");
    expect(html).toContain("Changed: visibility");
    expect(html).toContain('aria-expanded="false"');
  });

  it("shows an answered card with its summary", () => {
    const html = renderToStaticMarkup(createElement(ActivityRow, { entry: approval }));
    expect(html).toContain("Approved: Bash in Ops");
    expect(html).toContain("echo hi");
    expect(html).not.toContain("aria-expanded");
  });
});

describe("a hand-off to or from a linked server", () => {
  const crossing = (action: string, after: Record<string, unknown>): ActivityEntry => ({
    type: "admin", at: "2026-09-21T09:00:00.000Z", who: "Local service", what: "linked-server", action,
    target: { kind: "linked-server", id: "0123456789abcdef", name: "Branch office" },
    after: { bot: "b-writer", botName: "Writer", farBot: "b-scout", farBotName: "Scout", handoff: "h1", ...after },
  });

  it("shows the peer, both bots, the time and the result, and no hand-off text", () => {
    const html = renderToStaticMarkup(createElement(ActivityRow, { entry: crossing("linked-server.handoff", { direction: "sent", state: "started", text: "Draft the launch post" }) }));
    expect(html).toContain(">Branch office</span>");
    expect(html).toContain("Hand-off from Writer to Scout");
    expect(html).toContain('dateTime="2026-09-21T09:00:00.000Z"');
    expect(html).toContain(">Started</span>");
    expect(html).not.toContain("Draft the launch post");
    expect(html).not.toContain("aria-expanded");
  });

  it.each([
    ["linked-server.handoff", { direction: "received", state: "started" }, { from: "Scout", to: "Writer", result: "started" }],
    ["linked-server.handoff", { direction: "result-sent", state: "done" }, { from: "Scout", to: "Writer", result: "done" }],
    ["linked-server.handoff", { direction: "result-received", state: "failed" }, { from: "Writer", to: "Scout", result: "failed" }],
    ["linked-server.refused", { reason: "limit", count: 1 }, { from: "Scout", to: "Writer", result: "refused" }],
  ])("reads %s %o from the bot that asked to the bot that was asked", (action, after, expected) => {
    expect(crossingOf(crossing(action, after))).toEqual({ peer: "Branch office", ...expected });
  });

  it("names a bot by its id in a row from before names were kept, and leaves other rows alone", () => {
    expect(crossingOf(crossing("linked-server.handoff", { direction: "sent", state: "started", botName: undefined, farBotName: undefined }))).toMatchObject({ from: "b-writer", to: "b-scout" });
    expect(crossingOf(crossing("linked-server.update", {}))).toBeNull();
    expect(crossingOf(approval)).toBeNull();
  });
});
