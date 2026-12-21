import { describe, expect, it } from "vitest";

import { panelSection, threadStatus, type ThreadStatus } from "./thread-status";

const none = { waiting: false, running: false, queued: false, failed: false, closed: false };

describe("threadStatus", () => {
  it("gives each thread one state, the one that asks most of the person first", () => {
    expect(threadStatus(none)).toBe("idle");
    expect(threadStatus({ ...none, closed: true })).toBe("closed");
    expect(threadStatus({ ...none, closed: true, failed: true })).toBe("failed");
    expect(threadStatus({ ...none, failed: true, queued: true })).toBe("queued");
    expect(threadStatus({ ...none, queued: true, running: true })).toBe("running");
    expect(threadStatus({ waiting: true, running: true, queued: true, failed: true, closed: true })).toBe("waiting");
  });
});

describe("panelSection", () => {
  const statuses: ThreadStatus[] = ["running", "waiting", "queued", "idle", "closed", "failed"];
  const flags = [false, true];

  it("puts every combination of state and flags in exactly one section", () => {
    for (const status of statuses) for (const archived of flags) for (const snoozed of flags) for (const pinned of flags) {
      const section = panelSection({ archived, snoozed, pinned, status });
      if (archived) expect(section).toBe("archived");
      else if (snoozed) expect(section).toBe("snoozed");
      else if (pinned) expect(section).toBe("pinned");
      else expect(section).toBe({ waiting: "needsYou", failed: "needsYou", running: "inProgress", queued: "inProgress", idle: "recent", closed: "recent" }[status]);
    }
  });
});
