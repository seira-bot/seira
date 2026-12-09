import { describe, expect, it } from "vitest";

import { bodiesOf, bugHarness, validReport } from "./test-harness";

const NO_SECRETS = { GITHUB_APP_ID: "", GITHUB_APP_INSTALLATION_ID: "", GITHUB_APP_PRIVATE_KEY: "" };

const PROTECTED = [
  "192.168.1.20",
  "10.20.30.40",
  "100.64.0.5",
  "169.254.7.8",
  "127.0.0.1",
  "172.20.1.2",
  "fd12:3456:789a::1",
  "fe80::1ff:fe23:4567:890a",
  "alex@example.com",
  "202 555 0100",
  "alex",
];
const PERMITTED = ["TypeError: bad input", "at run (/srv/app/server.js:1:2)", "198.51.100.7", "203.0.113.9", "0.1.203", "darwin arm64, desktop app"];

const diagnostics = (extra: string) =>
  [
    "## Recent problems in this conversation, newest last",
    "2026-11-19T10:00:00.000Z tool Bash failed: TypeError: bad input",
    "",
    "## Server warnings and errors, newest last",
    `2026-11-19T10:00:01.000Z error peer ${extra} dropped, public peers 198.51.100.7 and 203.0.113.9`,
    "    at run (/srv/app/server.js:1:2)",
  ].join("\n");

const privateText = [
  "Hosts 192.168.1.20, 10.20.30.40 and 100.64.0.5 timed out.",
  "Link-local 169.254.7.8, loopback 127.0.0.1, other 172.20.1.2.",
  "IPv6 fd12:3456:789a::1 and fe80::1ff:fe23:4567:890a failed.",
  "Mail alex@example.com or call +1 202 555 0100.",
  "Files /home/alex/app/a.ts, /Users/alex/b.ts and C:\\Users\\alex\\c.ts. Ask alex.",
].join("\n");

const hostile = {
  appVersion: "0.1.203 alex@example.com 192.168.1.20",
  platform: "linux at /home/alex 10.20.30.40",
};
const good = { appVersion: "0.1.203", platform: "darwin arm64, desktop app" };

function expectPublic(sent: string, { structured }: { structured: boolean }) {
  for (const value of PROTECTED) expect(sent, value).not.toContain(value);
  for (const value of PERMITTED) {
    if (value === good.appVersion || value === good.platform) {
      if (structured) expect(sent, value).toContain(value);
    } else expect(sent, value).toContain(value);
  }
  expect(sent).toContain("«private address»");
}

describe("publication boundary", () => {
  it("hides private values and keeps public diagnostics in the issue", async () => {
    const h = bugHarness();
    expect((await h.send(validReport({ ...good, description: privateText, diagnostics: diagnostics("192.168.1.20 fd12:3456:789a::1 alex@example.com") }))).status).toBe(201);
    const [issue] = [...h.github.issues.values()];
    expectPublic(`${issue!.title}\n${issue!.body}`, { structured: true });
    expectPublic(bodiesOf(h.github.apiCalls()), { structured: true });
  });

  it("hides private values and keeps public diagnostics in the joined comment", async () => {
    const h = bugHarness();
    const text = diagnostics("10.20.30.40 100.64.0.5 fe80::1ff:fe23:4567:890a");
    await h.send(validReport({ ...good, description: "First report.", diagnostics: text }));
    expect((await h.send(validReport({ ...good, description: privateText, diagnostics: text }))).status).toBe(201);
    expect(h.github.comments).toHaveLength(1);
    expectPublic(h.github.comments[0]!.body, { structured: true });
  });

  it("hides private values and keeps public diagnostics in the dry-run preview of a new issue", async () => {
    const h = bugHarness({ DRY_RUN: "true", ...NO_SECRETS });
    const answer = (await (await h.send(validReport({ ...good, description: privateText, diagnostics: diagnostics("192.168.1.20") }))).json()) as {
      dryRun: { title: string; body: string };
    };
    expect(answer.dryRun.body).toContain("Sent from the Seira app.");
    expectPublic(JSON.stringify(answer.dryRun), { structured: true });
  });

  it("hides private values and keeps public diagnostics in the dry-run preview of a joined comment", async () => {
    const h = bugHarness({ DRY_RUN: "true", ...NO_SECRETS });
    const text = diagnostics("172.20.1.2 169.254.7.8");
    await h.send(validReport({ ...good, description: "First report.", diagnostics: text }));
    const answer = (await (await h.send(validReport({ ...good, description: privateText, diagnostics: text }))).json()) as {
      joined: boolean;
      dryRun: { title: string; body: string };
    };
    expect(answer.joined).toBe(true);
    expect(answer.dryRun.body).toContain("Another report of this error.");
    expectPublic(JSON.stringify(answer.dryRun), { structured: true });
  });

  it("drops a version and a platform of an unknown shape at every boundary", async () => {
    for (const env of [{}, { DRY_RUN: "true", ...NO_SECRETS }]) {
      const h = bugHarness(env);
      const text = diagnostics("192.168.1.20");
      const first = await h.send(validReport({ ...hostile, description: "First report.", diagnostics: text }));
      const second = await h.send(validReport({ ...hostile, description: "Second report.", diagnostics: text }));
      const answers = JSON.stringify([await first.json(), await second.json()]);
      const sent = `${bodiesOf(h.github.apiCalls())}\n${answers}`;
      for (const value of ["alex", "192.168.1.20", "10.20.30.40", "/home"]) expect(sent, value).not.toContain(value);
      expect(sent).toContain("unknown");
    }
  });
});
