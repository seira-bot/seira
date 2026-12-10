import { describe, expect, it } from "vitest";

import { questionOf, isTrustedAuthor, QUESTION_MAX } from "./questions";
import { APP_ID, bugHarness } from "./test-harness";

describe("questionOf", () => {
  it("reads the text between the markers", () => {
    expect(questionOf("<!-- seira-ask -->Which tool failed?<!-- /seira-ask -->\nThanks")).toBe("Which tool failed?");
  });

  it("accepts leading whitespace before the marker", () => {
    expect(questionOf("\n  <!-- seira-ask -->Which tool failed?")).toBe("Which tool failed?");
  });

  it("is not fooled by a marker that is not at the start", () => {
    expect(questionOf("Hello\n<!-- seira-ask -->Which tool failed?")).toBeNull();
    expect(questionOf("> <!-- seira-ask -->Quoted question?")).toBeNull();
    expect(questionOf(">\n> <!-- seira-ask -->Quoted question?")).toBeNull();
    expect(questionOf("```text\n<!-- seira-ask -->Fenced question?\n```")).toBeNull();
  });

  it("reads to the end when there is no close marker", () => {
    expect(questionOf("<!-- seira-ask -->\nWhich tool failed?\nAnd when?")).toBe("Which tool failed? And when?");
  });

  it("uses the first block only", () => {
    expect(questionOf("<!-- seira-ask -->one<!-- /seira-ask --> <!-- seira-ask -->two<!-- /seira-ask -->")).toBe("one");
  });

  it("removes other HTML comments, also an unclosed one", () => {
    expect(questionOf("<!-- seira-ask -->Which <!-- secret -->tool?<!-- /seira-ask -->")).toBe("Which tool?");
    expect(questionOf("<!-- seira-ask -->Which tool?<!-- never closed")).toBe("Which tool?");
  });

  it("removes control characters and collapses whitespace", () => {
    expect(questionOf("<!-- seira-ask -->  Which\u0000\u0007 \t\n\n  tool\r\n failed?  ")).toBe("Which tool failed?");
  });

  it("cuts a long question to 600 characters and ends it with an ellipsis", () => {
    const text = questionOf(`<!-- seira-ask -->${"word ".repeat(300)}`)!;
    expect(text).toHaveLength(QUESTION_MAX);
    expect(text.endsWith("…")).toBe(true);
    expect(questionOf(`<!-- seira-ask -->${"a".repeat(600)}`)).toHaveLength(600);
  });

  it("does not split a surrogate pair at the cut", () => {
    const text = questionOf(`<!-- seira-ask -->${"a".repeat(598)}😀😀`)!;
    expect(text.length).toBeLessThanOrEqual(QUESTION_MAX);
    expect(text).not.toMatch(/[\ud800-\udbff]…$/);
  });

  it("answers null for no block or an empty block", () => {
    expect(questionOf("A plain comment")).toBeNull();
    expect(questionOf(null)).toBeNull();
    expect(questionOf("<!-- seira-ask --><!-- /seira-ask -->")).toBeNull();
    expect(questionOf("<!-- seira-ask -->   \n <!-- only a comment -->")).toBeNull();
  });
});

describe("isTrustedAuthor", () => {
  const body = "<!-- seira-ask -->Which tool failed?";

  async function trust(
    user: { type: string; login: string },
    options: { app?: number | null; role?: string; fail?: "throw" | number; bots?: string } = {},
  ) {
    const h = bugHarness(options.bots === undefined ? { QUESTION_BOTS: "seira-rai[bot], Seira-Roctis[bot]" } : { QUESTION_BOTS: options.bots });
    if (options.role) h.github.roles.set(user.login, options.role);
    h.github.fail.permission = options.fail;
    const comment = { id: 1, body, user, performed_via_github_app: options.app == null ? null : { id: options.app } };
    const trusted = await isTrustedAuthor(h.env, h.deps, comment, new Map());
    return { trusted, permissionCalls: h.github.requests.filter((request) => request.path.includes("/collaborators/")).length };
  }

  it("trusts a bot in the list, trimmed and without regard to case", async () => {
    expect((await trust({ type: "Bot", login: "seira-rai[bot]" })).trusted).toBe(true);
    expect((await trust({ type: "Bot", login: "SEIRA-ROCTIS[bot]" })).trusted).toBe(true);
  });

  it("does not trust a bot that is not in the list", async () => {
    expect((await trust({ type: "Bot", login: "other-app[bot]" })).trusted).toBe(false);
  });

  it("does not trust a bot when the list is empty or missing", async () => {
    expect((await trust({ type: "Bot", login: "seira-rai[bot]" }, { bots: "" })).trusted).toBe(false);
  });

  it("does not trust a comment that the Worker App posted, even for a listed bot", async () => {
    expect((await trust({ type: "Bot", login: "seira-rai[bot]" }, { app: Number(APP_ID) })).trusted).toBe(false);
    expect((await trust({ type: "Bot", login: "seira-rai[bot]" }, { app: 1234 })).trusted).toBe(true);
  });

  it("trusts a user with write, maintain or admin role", async () => {
    for (const role of ["write", "maintain", "admin"]) {
      expect((await trust({ type: "User", login: "maintainer-one" }, { role })).trusted).toBe(true);
    }
  });

  it("does not trust a user with read or triage role", async () => {
    expect((await trust({ type: "User", login: "visitor-one" }, { role: "read" })).trusted).toBe(false);
    expect((await trust({ type: "User", login: "visitor-one" }, { role: "triage" })).trusted).toBe(false);
  });

  it("does not trust a user when the permission call fails or the user is unknown", async () => {
    expect((await trust({ type: "User", login: "maintainer-one" }, { role: "admin", fail: 500 })).trusted).toBe(false);
    expect((await trust({ type: "User", login: "maintainer-one" }, { role: "admin", fail: "throw" })).trusted).toBe(false);
    expect((await trust({ type: "User", login: "nobody" })).trusted).toBe(false);
  });

  it("does not trust another kind of account", async () => {
    expect((await trust({ type: "Organization", login: "some-org" }, { role: "admin" })).trusted).toBe(false);
  });

  it("asks GitHub once for each login in one cache", async () => {
    const h = bugHarness();
    h.github.roles.set("maintainer-one", "write");
    const cache = new Map();
    const comment = { id: 1, body, user: { type: "User", login: "Maintainer-One" } };
    expect(await isTrustedAuthor(h.env, h.deps, comment, cache)).toBe(true);
    expect(await isTrustedAuthor(h.env, h.deps, { ...comment, id: 2 }, cache)).toBe(true);
    expect(h.github.requests.filter((request) => request.path.includes("/collaborators/"))).toHaveLength(1);
  });
});
