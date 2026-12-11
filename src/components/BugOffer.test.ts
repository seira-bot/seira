import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";

import { setLocale } from "@/lib/i18n";
import type { Message } from "@/state/store";
import type { BugDraftView } from "../../shared/bug-offer";
import { BugDraftBody, BugDraftPanel, BugOfferLine } from "./BugOffer";
import { ChatErrorBanner } from "./ChatErrorBanner";

afterEach(() => { setLocale("en"); });

const text = (html: string) => html.replace(/<[^>]+>/g, "").replace(/&#x27;/g, "'").replace(/&amp;/g, "&");
const offered = (bugOffer: NonNullable<Message["bugOffer"]>): Message => ({ id: "m1", role: "bot", kind: "text", text: "Done.", at: 1, bugOffer } as Message);
const line = (message: Message) => renderToStaticMarkup(createElement(BugOfferLine, { message }));
const waiting = { id: "d1", state: "offer", from: "error", by: "Pippa", for: "user" } as const;

const view = (over: Partial<BugDraftView> = {}): BugDraftView => ({
  id: "d1", from: "error", by: "Pippa", state: "offer",
  title: "Reading a sheet fails", description: "Reading one sheet stopped with an error inside Seira.",
  diagnostics: "Seira 0.1.180 on Linux\nstep.fail read-sheet TypeError",
  included: { version: "0.1.180", platform: "Linux", model: "Claude Sonnet 5.5", activity: 12 },
  direct: true, formUrl: "https://github.com/seira-bot/seira/issues/new?title=x", ...over,
});

describe("the bug report offer line", () => {
  it("AC-01: says a bot wrote a report and offers to review it", () => {
    const html = line(offered(waiting));
    expect(text(html)).toBe("Something in Seira broke here. Pippa wrote a bug report.Review report");
    expect(html).toContain('aria-expanded="false"');
  });

  it("AC-11: shows nothing to a person the report is not for", () => {
    expect(line(offered({ ...waiting, for: "someone-else" }))).toBe("");
  });

  it("AC-04: says what became of a sent report, with a link to its issue", () => {
    const sent = line(offered({ ...waiting, state: "sent", issue: 512 }));
    expect(text(sent)).toBe("Bug report sent · #512");
    expect(sent).toContain('href="https://github.com/seira-bot/seira/issues/512"');
    expect(text(line(offered({ ...waiting, state: "joined", issue: 482 })))).toBe("Added to #482 · Already being looked at");
    expect(text(line(offered({ ...waiting, state: "sent" })))).toBe("Bug report sent · Got it, we're looking");
  });

  it("AC-07: says a report saved offline goes on its own", () => {
    expect(text(line(offered({ ...waiting, state: "saved" })))).toBe("Bug report saved · Sends when you're online");
  });

  it("AC-04: lets the fix status win over the offer's state", () => {
    const message = { ...offered({ ...waiting, state: "sent", issue: 512 }), bugReport: { id: "r1", status: "fixed", fixedIn: "0.1.181", running: true } } as Message;
    expect(text(line(message))).toBe("Bug report · Fixed in 0.1.181");
  });

  it("AC-10: leaves a failed turn's row to its own button", () => {
    expect(renderToStaticMarkup(createElement(BugOfferLine, { message: offered(waiting), hideOfferLine: true }))).toBe("");
  });
});

describe("the draft", () => {
  it("AC-06: opens in place, never as a dialog", () => {
    const html = renderToStaticMarkup(createElement(BugDraftPanel, { initialView: view(), onClose: () => undefined }));
    expect(html).toContain('role="region"');
    expect(html).not.toContain('role="dialog"');
    expect(html).not.toContain("aria-modal");
    expect(text(html)).toContain("Bug report from Pippa");
    expect(text(html)).toContain("Send report");
    expect(text(html)).toContain("Not now");
  });

  it("AC-08: shows the full issue text only in Advanced mode", () => {
    const body = (advanced: boolean) => renderToStaticMarkup(createElement(BugDraftBody, { view: view(), advanced }));
    expect(body(true)).toContain("step.fail read-sheet TypeError");
    expect(text(body(true))).toContain("The issue as it will appear");
    expect(body(false)).not.toContain("step.fail read-sheet TypeError");
    expect(text(body(false))).not.toContain("The issue as it will appear");
  });

  it("AC-09: says what the person wrote when they asked for the report", () => {
    const asked = text(renderToStaticMarkup(createElement(BugDraftBody, { view: view({ from: "devs" }), advanced: false })));
    expect(asked).toContain("Never included: your other messages, your files, or your account.");
    const own = text(renderToStaticMarkup(createElement(BugDraftBody, { view: view(), advanced: false })));
    expect(own).toContain("Never included: your messages, your files, or your account.");
  });

  it("AC-12: lists only included items that have a value", () => {
    for (const from of ["error", "devs"] as const) {
      const html = renderToStaticMarkup(createElement(BugDraftBody, { view: view({ from }), advanced: false }));
      const items = [...html.matchAll(/<li[^>]*>(.*?)<\/li>/g)].map((match) => text(match[1]));
      expect(items).toEqual(["Seira0.1.180 · Linux", "AIClaude Sonnet 5.5", "Recent activity12 lines"]);
      expect(text(html)).not.toContain("What happened");
      expect(text(html)).not.toContain("What went wrong");
      expect(text(html)).not.toContain("What you wrote");
      expect(html).toContain(">3</span>");
    }
  });

  it("AC-03: joins an open report about the same error", () => {
    const html = text(renderToStaticMarkup(createElement(BugDraftBody, { view: view({ same: { title: "Reading a sheet fails on merged cells", at: 1, issue: 482 } }), advanced: false })));
    expect(html).toContain("Already reported");
    expect(html).toContain("#482 Reading a sheet fails on merged cells");
    expect(html).toContain("Add my report");
    expect(html).not.toContain("Send report");
  });

  it("AC-05: links to GitHub when no relay takes the report", () => {
    const html = renderToStaticMarkup(createElement(BugDraftBody, { view: view({ direct: false }), advanced: false }));
    expect(html).toContain('href="https://github.com/seira-bot/seira/issues/new?title=x"');
    expect(text(html)).toContain("Open on GitHub");
    expect(text(html)).not.toContain("Send report");
  });
});

describe("the error banner's report", () => {
  const banner = (message: string) => text(renderToStaticMarkup(createElement(ChatErrorBanner, { message, threadId: "t1", onDismiss: () => undefined })));

  it("AC-02: offers a report only for an error that is Seira's own", () => {
    expect(banner("You are signed out. Sign in again.")).not.toContain("Review report");
    expect(banner("TypeError: Cannot read properties of undefined (reading 'rows')")).toContain("Review report");
    expect(text(renderToStaticMarkup(createElement(ChatErrorBanner, { message: "TypeError: Cannot read properties of undefined (reading 'rows')", onDismiss: () => undefined })))).not.toContain("Review report");
  });
});

describe("an answer to a question of the Seira team", () => {
  const answer = (over: Partial<BugDraftView> = {}) => view({ from: "devs", description: "It is version 4.2.", diagnostics: "", included: { version: "0.1.180", platform: "", activity: 0 }, formUrl: "",
    answer: { question: "Which version do you use?" }, ...over });
  const body = (props: Partial<Parameters<typeof BugDraftBody>[0]> = {}) => renderToStaticMarkup(createElement(BugDraftBody, { view: answer(), advanced: true, ...props }));
  const devsOffer = { id: "d1", state: "offer", from: "devs", by: "Pippa", for: "user", answer: true } as const;

  it("shows a withdrawn question as closed, with no send button", () => {
    const html = body({ view: answer({ answer: { question: "Which version do you use?", retired: true } }) });
    expect(text(html)).toContain("Which version do you use?");
    expect(text(html)).toContain("The team withdrew this question. Nothing was sent.");
    expect(text(html)).not.toContain("Send answer");
    expect(text(html)).toContain("Close");
  });

  it("keeps Send disabled for an edited question until the person confirms the new one", () => {
    const edited = answer({ answer: { question: "Which version and which system do you use?" } });
    const html = body({ view: edited, failure: "changed" });
    expect(text(html)).toContain("Which version and which system do you use?");
    expect(text(html)).toContain("The team changed its question. Read the new question, then confirm it before you send your answer.");
    expect(text(html)).toContain("I read the new question");
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>(?:(?!<\/button>)[\s\S])*Send answer/);
    const confirmed = body({ view: edited });
    expect(text(confirmed)).not.toContain("I read the new question");
    expect(confirmed).not.toMatch(/<button[^>]*disabled=""[^>]*>(?:(?!<\/button>)[\s\S])*Send answer/);
  });

  it("says a bot wrote the answer, and what became of it", () => {
    expect(text(line(offered(devsOffer)))).toBe("Pippa wrote your answer to the Seira team.Review report");
    expect(text(line(offered({ ...devsOffer, by: undefined })))).toBe("Your answer to the Seira team is ready.Review report");
    expect(text(line(offered({ ...devsOffer, state: "sent" })))).toBe("Answer sent to the Seira team");
  });

  it("shows the question, the answer as it will go, and one send button, with no report details", () => {
    const html = body();
    expect(text(html)).toContain("Pippa wrote this answer for the Seira team. It goes up as a comment on the public issue.");
    expect(text(html)).toContain("The team asked");
    expect(text(html)).toContain("Which version do you use?");
    expect(text(html)).toContain("Your answer");
    expect(text(html)).toContain("It is version 4.2.");
    expect(text(html)).toContain("Only this answer goes with it. Nothing else from this app is added.");
    expect(text(html)).toContain("Send answer");
    expect(text(html)).toContain("Not now");
    for (const absent of ["What's included", "The issue as it will appear", "Write it on GitHub", "Send report"]) expect(text(html)).not.toContain(absent);
    expect(text(body({ view: answer({ by: undefined }) }))).toContain("This answer goes to the Seira team as a comment on the public issue.");
  });

  it("explains a team that could not be reached and a closed report", () => {
    expect(text(body({ failure: "unreachable" }))).toContain("The Seira team could not be reached. Try again in a few minutes.");
    expect(text(body({ failure: "refused" }))).toContain("This report is closed, so the answer was not sent.");
  });
});
