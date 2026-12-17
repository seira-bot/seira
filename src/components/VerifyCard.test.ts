import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { VerifyCard } from "./VerifyCard";
import { t } from "@/lib/i18n";
import { showRun, type RunStep } from "@/lib/verify-steps";

const steps: RunStep[] = [
  { id: "s1", label: "doctor", command: "pnpm control:seira doctor --url http://127.0.0.1:8799", status: "passed", dryRun: false, verified: true },
  { id: "s2", label: "send", command: "node --experimental-strip-types scripts/control-seira.ts send --bot x --text y", status: "failed", dryRun: false, verified: true },
  { id: "s3", label: "git push", command: "git push origin main", status: "running", dryRun: false, verified: false },
];
const noop = () => undefined;
const render = (props: Partial<Parameters<typeof VerifyCard>[0]> = {}) =>
  renderToStaticMarkup(createElement(VerifyCard, { steps, canSave: true, skill: null, onJump: noop, onSave: noop, ...props }));

describe("VerifyCard", () => {
  it("renders nothing without steps", () => {
    expect(render({ steps: [] })).toBe("");
  });

  it("is one line in the transcript, not a card floating over it", () => {
    const markup = render();
    expect(markup).toContain(`aria-label="${t("chat.verify.aria")}"`);
    expect(markup).not.toContain("pointer-events-auto");
    expect(markup).not.toContain("absolute");
    expect(markup).not.toContain("<ol");
  });

  it("announces the counts and puts the failed count on its own collapsed button", () => {
    const markup = render();
    expect(markup).toMatch(/<span role="status" aria-live="polite" aria-atomic="true">3 steps · 2 verified · 1 running<\/span>/);
    expect(markup).toMatch(new RegExp(`<button type="button" aria-expanded="false" class="ui-pill text-danger">${t("chat.verify.failed", { count: 1 })}<svg`));
  });

  it("has no failed button when nothing failed", () => {
    const markup = render({ steps: [steps[0]!, steps[2]!] });
    expect(markup).toContain("2 steps · 1 verified · 1 running");
    expect(markup).not.toContain("aria-expanded");
  });

  it("offers Save, with what it does as the button's hint", () => {
    const markup = render();
    expect(markup).toContain(`title="${t("chat.verify.saveHint")}"`);
    expect(markup).toContain(t("chat.verify.save"));
  });

  it("has no Save when the run cannot be saved", () => {
    const markup = render({ canSave: false });
    expect(markup).not.toContain(t("chat.verify.save"));
    expect(markup).not.toContain(t("chat.verify.staged"));
  });

  it("says the skill is staged instead of offering Save again", () => {
    const markup = render({ skill: "pending" });
    expect(markup).toContain(t("chat.verify.staged"));
    expect(markup).not.toContain(t("chat.verify.save"));
  });

  it("says the skill is saved once it applied, with no review promised", () => {
    const markup = render({ skill: "saved" });
    expect(markup).toContain(t("chat.verify.saved"));
    expect(markup).not.toContain(t("chat.verify.staged"));
  });

  it("renders whatever steps it is given; whether one unverified command is worth a line is the caller's call", () => {
    const one = [steps[2]!];
    expect(render({ steps: one })).toContain("1 step · 1 running");
    expect(showRun(one)).toBe(false);
    expect(showRun(steps)).toBe(true);
  });
});
