import { describe, expect, it } from "vitest";

import { WITHHELD_NOTE } from "./publication";
import { bodiesOf, bugHarness, DIAGNOSTICS, validReport } from "./test-harness";

const NO_SECRETS = { GITHUB_APP_ID: "", GITHUB_APP_INSTALLATION_ID: "", GITHUB_APP_PRIVATE_KEY: "" };
const GOOD = { appVersion: "0.1.203", platform: "darwin arm64, desktop app" };
const CLEAN_DESCRIPTION = "The Bash tool failed twice. Public peers 198.51.100.7 and 203.0.113.9 timed out at run (/srv/app/server.js:1:2).";
const CLEAN_DIAGNOSTICS = `${DIAGNOSTICS}\n2026-11-19T10:00:02.000Z error peer 203.0.113.9 dropped`;

const PRIVATE: Array<[string, string, string]> = [
  ["a secret", "Token ghp_abcdefghijklmnopqrstuvwxyz0123456789 failed.", "ghp_abcdef"],
  ["a private IPv4 address", "Host 192.168.1.20 timed out.", "192.168.1.20"],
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

  it("withholds diagnostics with a private address or a home path and keeps the description", async () => {
    const sent = await run({ description: CLEAN_DESCRIPTION, diagnostics: DIAGNOSTICS.replace("    at run", "error peer 10.20.30.40 file /home/alex/app/x.js\n    at run") });
    expect(sent).toContain(WITHHELD_NOTE);
    expect(sent).toContain(CLEAN_DESCRIPTION);
    expect(sent).not.toContain("10.20.30.40");
    expect(sent).not.toContain("alex");
    expect(sent).not.toContain("x.js");
  });

  it("withholds a title that holds private data and never uses it", async () => {
    const sent = await run({ description: CLEAN_DESCRIPTION, title: "Crash for alex@example.com" });
    expect(sent).not.toContain("alex@example.com");
  });

  it("drops a version and a platform of an unknown shape", async () => {
    const sent = await run({ description: CLEAN_DESCRIPTION, appVersion: "0.1.203 alex@example.com", platform: "linux at /home/alex 10.20.30.40" });
    for (const value of ["alex", "10.20.30.40", "/home"]) expect(sent, value).not.toContain(value);
    expect(sent).toContain("unknown");
  });
});

describe("publication policy: titles", () => {
  it("uses a fixed title when the title or the first line is withheld, and a clean title as it is", async () => {
    const h = bugHarness();
    await h.send(validReport({ title: "Crash for alex@example.com" }));
    await h.send(validReport({ description: "Mail alex@example.com please.", diagnostics: "RangeError: z\n    at far (/srv/app/y.js:2:2)" }));
    await h.send(validReport({ title: "Custom title", diagnostics: "SyntaxError: q\n    at near (/srv/app/z.js:3:3)" }));
    expect([...h.github.issues.values()].map((issue) => issue.title)).toEqual(["Bug report from the Seira app", "Bug report from the Seira app", "Custom title"]);
  });
});
