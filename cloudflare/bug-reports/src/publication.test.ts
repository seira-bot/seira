import { describe, expect, it } from "vitest";

import { consentDigest, WITHHELD_NOTE } from "./publication";
import { bodiesOf, bugHarness, DIAGNOSTICS, validReport } from "./test-harness";

const NO_SECRETS = { GITHUB_APP_ID: "", GITHUB_APP_INSTALLATION_ID: "", GITHUB_APP_PRIVATE_KEY: "" };
const GOOD = { appVersion: "0.1.203", platform: "darwin arm64, desktop app" };
const CLEAN_DESCRIPTION = "The Bash tool failed twice. Public peers 198.51.100.7 and 203.0.113.9 timed out at run (/srv/app/server.js:1:2).";
const CLEAN_DIAGNOSTICS = `${DIAGNOSTICS}\n2026-11-19T10:00:02.000Z error peer 203.0.113.9 dropped`;

const PRIVATE: Array<[string, string, string]> = [
  ["a secret", "Token ghp_abcdefghijklmnopqrstuvwxyz0123456789 failed.", "ghp_abcdef"],
  ["a private IPv4 address", "Host 192.168.213.7 timed out.", "192.168.213.7"],
  ["a private IPv6 address", "Peer fd12:3456:789a::1 failed.", "fd12:3456:789a::1"],
  ["an email address", "Mail alex@example.com please.", "alex@example.com"],
  ["a home path", "File /home/alex/app/a.ts failed.", "alex"],
  ["a phone number", "Call +1 202 555 0100.", "555 0100"],
];

type Preview = { title: string; body: string };
const NEW_ISSUE = { name: "issue", run: (extra: Record<string, unknown>) => sendIssue(extra) };
const JOINED = { name: "joined comment", run: (extra: Record<string, unknown>) => sendJoined(extra) };
const DRY_NEW = { name: "dry-run issue preview", run: (extra: Record<string, unknown>) => sendDry(extra, false) };
const DRY_JOINED = { name: "dry-run joined preview", run: (extra: Record<string, unknown>) => sendDry(extra, true) };

/** Each runner returns the exact public text of its boundary (title and body). */
async function sendIssue(extra: Record<string, unknown>) {
  const h = bugHarness();
  expect((await h.send(validReport({ ...GOOD, diagnostics: CLEAN_DIAGNOSTICS, ...extra }))).status).toBe(201);
  const [issue] = [...h.github.issues.values()];
  return `${issue!.title}\n${issue!.body}\n${bodiesOf(h.github.apiCalls())}`;
}
async function sendJoined(extra: Record<string, unknown>) {
  const h = bugHarness();
  await h.send(validReport({ ...GOOD, description: "First report.", diagnostics: CLEAN_DIAGNOSTICS }));
  expect((await h.send(validReport({ ...GOOD, diagnostics: CLEAN_DIAGNOSTICS, ...extra }))).status).toBe(201);
  expect(h.github.comments).toHaveLength(1);
  return h.github.comments[0]!.body;
}
async function sendDry(extra: Record<string, unknown>, joined: boolean) {
  const h = bugHarness({ DRY_RUN: "true", ...NO_SECRETS });
  if (joined) await h.send(validReport({ ...GOOD, description: "First report.", diagnostics: CLEAN_DIAGNOSTICS }));
  const answer = (await (await h.send(validReport({ ...GOOD, diagnostics: CLEAN_DIAGNOSTICS, ...extra }))).json()) as { joined: boolean; dryRun: Preview };
  expect(answer.joined).toBe(joined);
  return JSON.stringify(answer.dryRun);
}

describe.each([NEW_ISSUE, JOINED, DRY_NEW, DRY_JOINED])("publication policy: $name", ({ run }) => {
  it("publishes clean text and structured fields as they are", async () => {
    const sent = await run({ description: CLEAN_DESCRIPTION });
    expect(sent).toContain(CLEAN_DESCRIPTION);
    expect(sent).toContain("peer 203.0.113.9 dropped");
    expect(sent).toContain("at run (/srv/app/server.js:1:2)");
    expect(sent).toContain(GOOD.appVersion);
    expect(sent).toContain(GOOD.platform);
    expect(sent).not.toContain(WITHHELD_NOTE);
  });

  it.each(PRIVATE)("withholds a description with %s and shows no part of it", async (_name, description, marker) => {
    const sent = await run({ description });
    expect(sent).toContain(WITHHELD_NOTE);
    expect(sent).not.toContain(marker);
    expect(sent).not.toContain("failed.");
    expect(sent).not.toContain("«");
  });

  it("withholds all free text when diagnostics hold a private address or a home path", async () => {
    const sent = await run({ description: CLEAN_DESCRIPTION, diagnostics: DIAGNOSTICS.replace("    at run", "error peer 10.77.130.9 file /home/alex/app/x.js\n    at run") });
    expect(sent).toContain(WITHHELD_NOTE);
    expect(sent).not.toContain(CLEAN_DESCRIPTION);
    expect(sent).not.toContain("10.77.130.9");
    expect(sent).not.toContain("alex");
    expect(sent).not.toContain("x.js");
  });

  it("publishes without consent nothing, and the same for a changed text or a malformed digest", async () => {
    const approved = validReport({ ...GOOD, diagnostics: CLEAN_DIAGNOSTICS, description: CLEAN_DESCRIPTION }).consent as string;
    const stale = { description: `${CLEAN_DESCRIPTION}!`, consent: approved };
    const cases: Array<[string, Record<string, unknown>]> = [
      ["no consent", { description: CLEAN_DESCRIPTION, consent: undefined }],
      ["consent for a text with one character changed", stale],
      ["upper-case digest", { description: CLEAN_DESCRIPTION, consent: approved.toUpperCase() }],
      ["short digest", { description: CLEAN_DESCRIPTION, consent: approved.slice(1) }],
      ["digest of the wrong type", { description: CLEAN_DESCRIPTION, consent: 12345 }],
      ["digest that is not hex", { description: CLEAN_DESCRIPTION, consent: "z".repeat(64) }],
    ];
    for (const [name, extra] of cases) {
      const sent = await run(extra);
      expect(sent, name).toContain(WITHHELD_NOTE);
      expect(sent, name).not.toContain(CLEAN_DESCRIPTION);
      expect(sent, name).not.toContain("peer 203.0.113.9 dropped");
      expect(sent, name).toContain(GOOD.appVersion);
    }
  });

  it("withholds a title that holds private data and never uses it", async () => {
    const sent = await run({ description: CLEAN_DESCRIPTION, title: "Crash for alex@example.com" });
    expect(sent).not.toContain("alex@example.com");
  });

  it("drops a version and a platform of an unknown shape", async () => {
    const sent = await run({ description: CLEAN_DESCRIPTION, appVersion: "0.1.203 alex@example.com", platform: "linux at /home/alex 10.77.130.9" });
    for (const value of ["alex", "10.77.130.9", "/home"]) expect(sent, value).not.toContain(value);
    expect(sent).toContain("unknown");
  });
});

describe("publication policy: titles", () => {
  it("uses a fixed title when the free text is withheld, and a clean approved title as it is", async () => {
    const h = bugHarness();
    await h.send(validReport({ title: "Crash for alex@example.com" }));
    await h.send(validReport({ description: "Mail alex@example.com please.", diagnostics: "RangeError: z\n    at far (/srv/app/y.js:2:2)" }));
    await h.send(validReport({ title: "Custom title", diagnostics: "SyntaxError: q\n    at near (/srv/app/z.js:3:3)" }));
    await h.send(validReport({ title: "Another title", diagnostics: "URIError: r\n    at here (/srv/app/w.js:4:4)", consent: undefined }));
    expect([...h.github.issues.values()].map((issue) => issue.title)).toEqual([
      "Bug report from the Seira app",
      "Bug report from the Seira app",
      "Custom title",
      "Bug report from the Seira app",
    ]);
  });
});

describe("consent digest", () => {
  it("computes the shared test vector", async () => {
    const digest = await consentDigest({
      title: "Crash on start",
      description: "The app closes after the splash screen.",
      diagnostics: "Error: example failure at start",
      appVersion: "0.1.200",
      platform: "linux-x64",
      kind: "bug",
    });
    expect(digest).toBe("b4ea1bf3cc7f746c4a41e7417ad1989a5b16876a7964b29493f2e928a3083426");
  });

  it("uses an empty title and the kind bug when they are missing", async () => {
    const base = { description: "d", diagnostics: "x", appVersion: "0.1.1", platform: "linux" };
    expect(await consentDigest({ ...base, title: undefined, kind: undefined })).toBe(await consentDigest({ ...base, title: "", kind: "bug" }));
    expect(await consentDigest({ ...base, title: undefined, kind: "idea" })).not.toBe(await consentDigest({ ...base, title: undefined, kind: undefined }));
  });
});

describe("deduplication keeps the consent state", () => {
  const withConsent = () => validReport({ ...GOOD, diagnostics: CLEAN_DIAGNOSTICS, description: CLEAN_DESCRIPTION });
  const withoutConsent = () => validReport({ ...GOOD, diagnostics: CLEAN_DIAGNOSTICS, description: CLEAN_DESCRIPTION, consent: undefined });
  const idOf = async (response: Response) => ((await response.json()) as { id: string }).id;

  it("publishes an approved report that follows a withheld one, as a comment on the same issue", async () => {
    const h = bugHarness();
    const first = await idOf(await h.send(withoutConsent()));
    const second = await idOf(await h.send(withConsent()));
    expect(second).not.toBe(first);
    const [issue] = [...h.github.issues.values()];
    expect(issue!.body).toContain(WITHHELD_NOTE);
    expect(issue!.body).not.toContain(CLEAN_DESCRIPTION);
    expect(h.github.comments).toHaveLength(1);
    expect(h.github.comments[0]!.body).toContain(CLEAN_DESCRIPTION);
    expect(h.github.comments[0]!.body).not.toContain(WITHHELD_NOTE);
  });

  it("files a withheld report that follows an approved one without leaking or unpublishing", async () => {
    const h = bugHarness();
    await h.send(withConsent());
    const [issue] = [...h.github.issues.values()];
    const before = issue!.body;
    expect((await h.send(withoutConsent())).status).toBe(201);
    expect(h.github.issues.size).toBe(1);
    expect(issue!.body).toBe(before);
    expect(h.github.comments).toHaveLength(1);
    expect(h.github.comments[0]!.body).toContain(WITHHELD_NOTE);
    expect(h.github.comments[0]!.body).not.toContain(CLEAN_DESCRIPTION);
    expect(h.github.comments[0]!.body).not.toContain("peer 203.0.113.9 dropped");
  });

  it("still answers the same withheld report again with the same id", async () => {
    const h = bugHarness();
    const first = await idOf(await h.send(withoutConsent()));
    expect(await idOf(await h.send(withoutConsent()))).toBe(first);
    expect(h.github.comments).toHaveLength(0);
  });

  it("does the same in dry-run mode", async () => {
    const h = bugHarness({ DRY_RUN: "true", ...NO_SECRETS });
    const first = (await (await h.send(withoutConsent())).json()) as { id: string; dryRun: Preview };
    const second = (await (await h.send(withConsent())).json()) as { id: string; joined: boolean; dryRun: Preview };
    expect(second.id).not.toBe(first.id);
    expect(second.joined).toBe(true);
    expect(first.dryRun.body).toContain(WITHHELD_NOTE);
    expect(second.dryRun.body).toContain(CLEAN_DESCRIPTION);
    const third = (await (await h.send(withoutConsent())).json()) as { id: string; dryRun: Preview };
    expect(third.id).toBe(first.id);
  });
});
