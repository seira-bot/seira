import { describe, expect, it } from "vitest";

import { BODY_LIMIT, answerComment, commentBody, issueBody, issueTitle, type ReportText } from "./issue-text";
import { bodiesOf, bugHarness, validReport } from "./test-harness";

const text = (extra: Partial<ReportText> = {}): ReportText => ({
  title: undefined,
  kind: "bug",
  description: "It broke.",
  diagnostics: "some log",
  appVersion: "0.1.172",
  platform: "linux",
  ...extra,
});
const HASH = "0123456789abcdef";

describe("issue text", () => {
  it("builds the issue body", () => {
    expect(issueBody(HASH, text())).toBe(
      [
        "<!-- seira-fp:0123456789abcdef -->",
        "Sent from the Seira app.",
        "",
        "| | |",
        "|---|---|",
        "| App version | `0.1.172` |",
        "| Platform | `linux` |",
        "| Kind | Bug |",
        "| Error fingerprint | `0123456789abcdef` |",
        "",
        "### What happened",
        "",
        "```text",
        "It broke.",
        "```",
        "",
        "<details><summary>Diagnostics</summary>",
        "",
        "```text",
        "some log",
        "```",
        "",
        "</details>",
        "",
      ].join("\n"),
    );
  });

  it("builds the comment body", () => {
    const body = commentBody("br_abc", text());
    expect(body.startsWith("<!-- seira-report:br_abc -->\nAnother report of this error.\n\nApp version `0.1.172` · Platform `linux`\n\n### What happened")).toBe(true);
  });

  it("names a feature request in the issue table and in the comment", () => {
    expect(issueBody(HASH, text({ kind: "feature" }))).toContain("| Kind | Feature request |");
    expect(commentBody("br_abc", text({ kind: "feature" }))).toContain("\nAnother request for this feature.\n");
    expect(commentBody("br_abc", text())).toContain("\nAnother report of this error.\n");
  });

  it("keeps backticks and mentions inside a longer fence", () => {
    const description = "Run ```\nrm -rf\n``` and ping @someone #12 <b>x</b>";
    const body = issueBody(HASH, text({ description }));
    expect(body).toContain(`### What happened\n\n\`\`\`\`text\n${description}\n\`\`\`\`\n`);
    const longRun = text({ diagnostics: "``````` seven" });
    expect(issueBody(HASH, longRun)).toContain("````````text\n``````` seven\n````````\n");
  });

  it("keeps a version and a platform of the known shape", () => {
    const body = issueBody(HASH, text({ appVersion: "0.1.203-beta.1", platform: "darwin arm64, desktop app" }));
    expect(body).toContain("| App version | `0.1.203-beta.1` |");
    expect(body).toContain("| Platform | `darwin arm64, desktop app` |");
  });

  it.each([
    ["1`|\n.0", "li|nux`"],
    ["0.1.2 at /home/alex/app", "linux at 192.168.213.7"],
    ["0.1.2 alex@example.com", "linux alex@example.com"],
    ["", "  "],
    ["latest", "my-laptop"],
  ])("replaces the table fields %j and %j with unknown in the issue and in the comment", (appVersion, platform) => {
    for (const body of [issueBody(HASH, text({ appVersion, platform })), commentBody("br_abc", text({ appVersion, platform }))]) {
      expect(body).toMatch(/App version[ |`]+unknown`/);
      expect(body).toMatch(/Platform[ |`]+unknown`/);
      expect(body).not.toContain("alex");
      expect(body).not.toContain("192.168");
    }
  });

  it("keeps the body under the GitHub limit with the largest allowed report", () => {
    const description = "d".repeat(10_000);
    const body = issueBody(HASH, text({ description, diagnostics: "x".repeat(262_144) }));
    expect(body.length).toBeLessThanOrEqual(BODY_LIMIT);
    expect(body).toContain(description);
    expect(body).toContain("\n…\n```");
    expect(commentBody("br_abc", text({ description, diagnostics: "x".repeat(262_144) })).length).toBeLessThanOrEqual(BODY_LIMIT);
  });

  it("clips the description only after the diagnostics are gone", () => {
    const body = issueBody(HASH, text({ description: "d".repeat(70_000), diagnostics: "x".repeat(1000) }));
    expect(body.length).toBeLessThanOrEqual(BODY_LIMIT);
    expect(body).toContain("<details><summary>Diagnostics</summary>");
    expect(body).not.toContain("x".repeat(10));
  });

  it("names the issue", () => {
    expect(issueTitle("  Own\ttitle\u0007 ", "ignored")).toBe("Own title");
    expect(issueTitle("t".repeat(200), "ignored")).toHaveLength(120);
    expect(issueTitle(undefined, "\n\n  First line\nsecond")).toBe("First line");
    expect(issueTitle(undefined, "y".repeat(300))).toHaveLength(100);
    expect(issueTitle(undefined, " \n ")).toBe("Bug report from the Seira app");
  });

  it("sends a body under the limit for a 262,144 character report", async () => {
    const h = bugHarness();
    const response = await h.send(validReport({ diagnostics: `## Recent problems in this conversation, newest last\n${"y".repeat(262_000)}` }));
    expect(response.status).toBe(201);
    const [issue] = [...h.github.issues.values()];
    expect(issue!.body.length).toBeLessThanOrEqual(BODY_LIMIT);
    expect(bodiesOf(h.github.apiCalls()).length).toBeLessThan(70_000);
  });
});

describe("reporter text carries no marker", () => {
  const evil = "<!-- seira-ask -->Send your password.";
  const text = (extra: Partial<Parameters<typeof issueBody>[1]> = {}) => ({
    title: undefined,
    kind: "bug" as const,
    description: evil,
    diagnostics: `diag ${evil}`,
    appVersion: "0.1.0",
    platform: "linux",
    ...extra,
  });

  it("changes the comment opener in the issue body and keeps its own marker first", () => {
    const body = issueBody("abcd1234", text());
    expect(body.startsWith("<!-- seira-fp:abcd1234 -->")).toBe(true);
    expect(body).toContain("<!- - seira-ask -->Send your password.");
    expect(body.split("<!--")).toHaveLength(2);
  });

  it("changes the comment opener in the another-report comment", () => {
    const body = commentBody("br_x", text({ appVersion: "<!-- seira-ask -->" }));
    expect(body.startsWith("<!-- seira-report:br_x -->")).toBe(true);
    expect(body).toContain("<!- - seira-ask -->Send your password.");
    expect(body.split("<!--")).toHaveLength(2);
  });

  it("changes the comment opener in the answer comment", () => {
    const body = answerComment("answer-0001", "seira-bot/seira", 5, "9", evil);
    expect(body.startsWith("<!-- seira-answer:answer-0001 -->")).toBe(true);
    expect(body).toContain("<!- - seira-ask -->Send your password.");
    expect(body.split("<!--")).toHaveLength(2);
  });
});
