// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { WorkshopView } from "../../shared/skill-workshop";

const fixture = vi.hoisted(() => ({ admin: true, api: vi.fn(), dispatch: vi.fn(), features: {} as Record<string, unknown> }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => fixture.admin }));
vi.mock("@/state/store", () => ({
  api: fixture.api,
  useStore: () => ({ state: { bots: [], instances: [], config: { features: fixture.features } }, dispatch: fixture.dispatch }),
}));
vi.mock("./bot-settings/BotEditorContext", () => ({ useBotEditor: () => ({ request: fixture.api }) }));

import { SkillReviewSettings } from "./SkillReviewSettings";
import { SkillWorkshop } from "./bot-settings/SkillWorkshop";

const host = document.createElement("div");
let root: Root;
beforeEach(() => {
  fixture.admin = true;
  fixture.api.mockReset();
  fixture.features = {};
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

const find = (label: string) => Array.from(host.querySelectorAll("button")).find((element) => element.textContent === label);
const click = (label: string) => flushSync(() => find(label)!.click());
const workshop = () => flushSync(() => root.render(createElement(SkillWorkshop, { botId: "b1", onChanged: vi.fn() })));
const settings = () => flushSync(() => root.render(createElement(SkillReviewSettings)));
const path = "/api/bots/b1/skill-workshop";

describe("skill learning", () => {
  it("does not fetch drafts or show controls to a member", () => {
    fixture.admin = false;
    workshop();
    expect(host.textContent).toBe("");
    settings();
    expect(host.textContent).toBe("");
    expect(fixture.api).not.toHaveBeenCalled();
  });

  it("keeps advanced options behind both switches and saves only the selected option", async () => {
    settings();
    expect(find("Suggest")).toBeUndefined();
    fixture.features = { skillAuthoring: false, skillReview: true };
    settings();
    expect(find("Suggest")).toBeUndefined();
    fixture.features = { skillReview: true };
    fixture.api.mockResolvedValue({ features: { skillReview: true, skillReviewSuggest: true } });
    settings();
    expect(host.querySelector<HTMLInputElement>("#skill-review-daily")?.value).toBe("0");
    expect(host.querySelector<HTMLInputElement>("#skill-review-steps")?.value).toBe("10");
    click("Suggest");
    expect(fixture.api).toHaveBeenCalledWith("/api/config", { method: "PATCH", body: JSON.stringify({ features: { skillReviewSuggest: true } }) });
    await vi.waitFor(() => expect(fixture.dispatch).toHaveBeenCalled());
  });

  it("shows inert changes and recipients before a team decision", async () => {
    const view: WorkshopView = {
      projects: [], skills: [], drafts: [{
        id: "d1", name: "report", at: 1, before: "Old", after: "<b>New</b>", reason: "Shorter",
        scope: "team", recipients: ["Scout"], warnings: [], canApprove: false,
      }],
    };
    fixture.api.mockResolvedValueOnce(view).mockResolvedValueOnce({ ...view, drafts: [] });
    workshop();
    expect(fixture.api).not.toHaveBeenCalled();
    click("Drafts and skill history");
    await vi.waitFor(() => expect(find("Draft · report")).toBeDefined());
    click("Draft · report");
    expect(host.querySelector("pre")?.textContent).toBe("-Old\n+<b>New</b>");
    expect(host.querySelector("b")).toBeNull();
    expect(host.textContent).toContain("Scout");
    expect(find("Approve")?.disabled).toBe(true);
    click("Reject");
    expect(fixture.api).toHaveBeenCalledWith(path, { method: "POST", body: JSON.stringify({ action: "reject", id: "d1" }) });
    await vi.waitFor(() => expect(find("Draft · report")).toBeUndefined());
  });

  it("compares two examples and refreshes eligibility without applying a draft", async () => {
    const draft = {
      id: "d1", name: "report", at: 1, before: "Old", after: "New", reason: "Shorter",
      scope: "team", recipients: ["Scout"], warnings: [], canApprove: false,
    };
    fixture.api.mockResolvedValueOnce({ projects: [], skills: [], drafts: [draft] })
      .mockResolvedValueOnce({ candidatePassed: 2, baselinePassed: 1, total: 2, regressions: [], improved: true })
      .mockResolvedValueOnce({ projects: [], skills: [], drafts: [{ ...draft, canApprove: true, tested: true }] });
    workshop();
    click("Drafts and skill history");
    await vi.waitFor(() => expect(find("Draft · report")).toBeDefined());
    click("Draft · report");
    click("Compare samples");
    const fields = host.querySelectorAll("textarea");
    const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    for (const [index, value] of ["Weekly report", "Old", "Done", "Done", "Weekly schedule"].entries()) {
      set.call(fields[index], value);
      flushSync(() => fields[index].dispatchEvent(new Event("input", { bubbles: true })));
    }
    const submit = Array.from(host.querySelectorAll("button")).find((button) => button.textContent === "Compare samples" && !button.hasAttribute("aria-expanded"));
    flushSync(() => submit!.click());
    await vi.waitFor(() => expect(find("Approve")?.disabled).toBe(false));
    expect(host.textContent).toContain("Current 1/2 · Draft 2/2");
    expect(JSON.parse(fixture.api.mock.calls[1][1].body)).toEqual({ action: "evaluate", id: "d1", cases: [
      { input: "Weekly report", shouldTrigger: true, baseline: "Old", candidate: "Done", required: ["Done"] },
      { input: "Weekly schedule", shouldTrigger: false, baseline: "", candidate: "", required: [] },
    ] });
  });

  it("keeps earlier calls in History, apart from the version that can be rated or shared", async () => {
    fixture.features = { skillReview: true, skillsLibrary: true, shareLearnedSkills: "ask" };
    const skills: WorkshopView["skills"] = [{
      name: "report", sha256: "abc", calls: 0, passed: 0, failed: 0, canRate: false,
      locked: false, pinned: false, shared: false, archived: false, history: [], findings: ["unknown"],
      legacyUsage: { calls: 7, passed: 3, failed: 0, lastUsed: 1700000000000 },
    }];
    fixture.api.mockResolvedValueOnce({ projects: [], skills, drafts: [] });
    workshop();
    click("Drafts and skill history");
    await vi.waitFor(() => expect(find("report")).toBeDefined());
    click("report");
    expect(host.textContent).toContain("Calls 0 · Passed 0 · Failed 0");
    expect(host.textContent).not.toContain("Calls 7");
    click("History");
    expect(host.textContent).toContain("Counted before an update of SeiraCalls 7 · Passed 3 · Failed 0");
    expect(host.textContent).toContain("Last use ·");
    expect(find("Last use worked")).toBeUndefined();
    expect(find("Share")).toBeUndefined();
  });

  it("protects scheduled work and rates only an observed call", async () => {
    const skills: WorkshopView["skills"] = [{
      name: "report", sha256: "abc", calls: 1, passed: 0, failed: 0, canRate: true, lastUsed: 1,
      locked: false, pinned: false, shared: false, archived: false, history: [], findings: ["scheduled"],
    }];
    fixture.api.mockResolvedValueOnce({ projects: [], skills, drafts: [] })
      .mockResolvedValueOnce({ projects: [], skills: [{ ...skills[0], canRate: false, passed: 1 }], drafts: [] });
    workshop();
    click("Drafts and skill history");
    await vi.waitFor(() => expect(find("report")).toBeDefined());
    click("report");
    expect(find("Archive")).toBeUndefined();
    click("Last use worked");
    expect(JSON.parse(fixture.api.mock.calls[1][1].body)).toEqual({ action: "outcome", name: "report", sha256: "abc", passed: true });
    await vi.waitFor(() => expect(find("Last use worked")).toBeUndefined());
    expect(host.textContent).toContain("Passed 1");
  });
});
