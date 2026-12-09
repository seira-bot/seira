import { describe, expect, it } from "vitest";

import { redactReportText } from "./devs-report.ts";
import { buildOfferReport, cleanReportText, offerFingerprint, publicDevsReport, publicTextCleaner, type OfferReportInput } from "./bug-offer-report.ts";

const MESSAGE = "Sinta, please merge sales-report.xlsx with the March numbers and send it to the board before noon.";
const STACK = [
  "TypeError: Cannot read properties of undefined (reading 'rows') in /home/rama/Documents/Klien Sinta/sales-report.xlsx",
  "    at readSheet (/home/rama/.local/share/seira/server/drivers/agents-files.ts:212:17)",
].join("\n");

function input(extra: Partial<OfferReportInput> = {}): OfferReportInput {
  return {
    installId: "4b7c1f2e-0a9d-4c2b-9f1e-6d5a4b3c2d1e", appVersion: "0.1.178", platform: "linux x64, desktop app", os: "linux 6.8.0 x64",
    runsOn: "desktop app", node: "v24.1.0", language: "en",
    error: { text: STACK, tool: "mcp__agents__read_sheet" }, where: "step", recovered: true,
    steps: [{ tool: "Read", ok: true }, { tool: "mcp__agents__read_sheet", ok: false }, { tool: "mcp__github__create_issue", ok: true }],
    engine: { name: "Claude Code", model: "claude-opus-5-5", health: "available, signed in" },
    problems: [`2026-11-19T09:00:00.000Z tool mcp__agents__read_sheet failed: could not read /home/rama/Klien Sinta/sales-report.xlsx for sinta@example.com`],
    log: [`2026-11-19T09:00:01.000Z warn ${MESSAGE}`, "2026-11-19T09:00:02.000Z warn open C:\\Users\\Rama\\Desktop\\budget 2027.docx failed"],
    names: ["Sinta", "Rama Aditya"], messages: [MESSAGE],
    ...extra,
  };
}

describe("the report a bot writes after Seira's own error (AC-03)", () => {
  it("holds no person's name, file name, path, address or message text, in any field", () => {
    const report = buildOfferReport(input());
    const text = JSON.stringify(report.payload);
    for (const part of ["Sinta", "sinta", "Rama", "sales-report", "budget 2027", "/home/rama", "Klien", "C:\\\\Users", "example.com", "March numbers", "merge sales"]) {
      expect(text).not.toContain(part);
    }
    expect(report.payload.diagnostics).toContain("<file>.xlsx");
    expect(report.payload.diagnostics).toContain("«message text»");
    expect(report.payload.diagnostics).toContain("server/drivers/agents-files.ts:212:17");
    expect(report.payload.diagnostics).not.toMatch(/^Install:/m);
    expect(report.payload.contactEmail).toBeUndefined();
  });

  it("is written from fixed sentences: the title and description name the step, never the person's words", () => {
    const report = buildOfferReport(input());
    expect(report.title).toBe("Step read_sheet fails: Cannot read properties of undefined (reading 'rows') in <file>.xlsx");
    expect(report.payload.title).toBe(report.title);
    expect(report.payload.description).toContain("The bot went on and finished the task another way.");
    expect(report.payload.diagnostics).toContain("2. read_sheet · failed");
    expect(report.payload.diagnostics).toContain("3. a connected app's tool · done");
    expect(report.payload.fingerprint).toEqual({ kind: "TypeError: Cannot read properties of undefined (reading 'rows') in <file>.xlsx", step: "read_sheet", frame: "readSheet (server/drivers/agents-files.ts)" });
    expect(report.hash).toMatch(/^[0-9a-f]{16}$/);
    expect(report.model).toBe("claude-opus-5-5");
    expect(report.activity).toBe(3);
  });

  it("gives the same hash for the same fault in another person's conversation", () => {
    const other = buildOfferReport(input({ error: { text: STACK.replaceAll("Klien Sinta", "Client Budi").replaceAll("/home/rama", "/home/budi"), tool: "agents__read_sheet" }, names: ["Budi"], messages: ["Budi here"] }));
    expect(other.hash).toBe(buildOfferReport(input()).hash);
  });

  it("names a failed turn and a failed request in their own words", () => {
    expect(buildOfferReport(input({ error: { text: "TypeError: x is not a function" }, where: "turn" })).title).toBe("A turn stops: x is not a function");
    expect(buildOfferReport(input({ error: { text: "TypeError: x is not a function" }, where: "request", steps: [] })).title).toBe("A request fails: x is not a function");
  });
});

describe("cleaning a line of a report", () => {
  it("keeps Seira's own code in a path and removes the rest", () => {
    expect(cleanReportText("at f (/opt/Seira/resources/app/dist-server/index.js:1:2)")).toBe("at f (dist-server/index.js:1:2)");
    expect(cleanReportText("could not open ~/notes/plan.md and /var/tmp/x")).toBe("could not open <file>.md and <path>");
    expect(cleanReportText("a / b and 1/2")).toBe("a / b and 1/2");
    expect(cleanReportText("open /home/a/Klien Budi/q1 plan.xlsx failed")).toBe("open <file>.xlsx failed");
    expect(cleanReportText("open C:\\Users\\Budi\\Desktop\\budget 2027.docx failed")).toBe("open <file>.docx failed");
  });
});

describe("cleaning bot names and other names", () => {
  it("shows a bot as <bot> and a person as <name>, longest name first, and leaves Seira alone", () => {
    const text = "Paladin Prime told Rina Hartono and Paladin about Seira and ACME Leadership";
    expect(cleanReportText(text, { names: ["Rina Hartono", "ACME Leadership"], bots: ["Paladin", "Paladin Prime", "Seira", "x"] }))
      .toBe("<bot> told <name> and <bot> about Seira and <name>");
  });
});

describe("a @devs report as a public issue (AC-01 to AC-05)", () => {
  const base = { installId: "abc", source: "bot" as const, appVersion: "0.1.178", platform: "linux", diagnostics: "Bot: Paladin (p1)\nGroup chat: g1" };

  it("cleans the description: each word of a person name, bots, groups, paths, mail and links", () => {
    const description = "Ahmed Fauzi said Paladin failed in the Strategy Room: /srv/acme/workspace, /srv/acme/a.xlsx, ahmed@acme.test, https://acme.test/x and Fauzi again";
    const report = publicDevsReport({ ...base, description, title: "Ahmed cannot open the file" }, [], { names: ["Ahmed Fauzi"], bots: ["Paladin"], others: ["Strategy Room"] });
    expect(report.description).toBe("<name> said <bot> failed in the <name>: <path>, <file>.xlsx, <email>, https://acme.test/… and <name> again");
    expect(report.title).not.toMatch(/Ahmed/);
    expect(report.diagnostics).toBe("Bot: <bot> (p1)\nGroup chat: g1");
  });

  it("does not remove the person's own words, only what names someone", () => {
    const report = publicDevsReport({ ...base, description: "What they wrote: the send button froze" }, [], { names: ["Ahmed Fauzi"], bots: ["Paladin"] });
    expect(report.description).toBe("What they wrote: the send button froze");
  });
});

describe("product words stay in a public report", () => {
  const base = { installId: "abc", source: "bot" as const, appVersion: "0.1.178", platform: "linux" };
  const diagnostics = "Engine: Claude (claude), model claude-sonnet-5\nproblem: your ChatGPT account (used by Codex)\nClaude Helper told Martin about Atlas";

  it("keeps an engine name that a bot or a person is called, and still removes the rest of the name", () => {
    const report = publicDevsReport({ ...base, description: "Claude Martin asked Codex and Claude Helper", diagnostics }, [],
      { names: ["Claude Martin"], bots: ["Codex", "Claude", "Claude Helper", "Atlas"] });
    expect(report.diagnostics).toBe("Engine: Claude (claude), model claude-sonnet-5\nproblem: your ChatGPT account (used by Codex)\n<bot> told <name> about <bot>");
    expect(report.description).toBe("<name> asked Codex and <bot>");
  });

  it("keeps the words it is told to keep, and cleans the title with the same rule", () => {
    const report = publicDevsReport({ ...base, description: "x", diagnostics, title: "Atlas cannot reach Codex for Martin" }, [],
      { names: ["Claude Martin"], bots: ["Codex", "Atlas"], keep: ["atlas"] });
    expect(report.diagnostics).toContain("about Atlas");
    expect(report.title).toBe("Atlas cannot reach Codex for");
  });

  it("compares a whole name, so a longer name with a product word is still removed", () => {
    expect(cleanReportText("Gemini Pro and Gemini", { bots: ["Gemini Pro", "Gemini"] })).toBe("<bot> and Gemini");
  });
});

describe("a @devs report as a public issue (AC-09)", () => {
  it("drops the address and the install line, and cleans paths out of the diagnostics", () => {
    const report = publicDevsReport({ installId: "abc", source: "bot", description: "Pictures never load", appVersion: "0.1.178", platform: "linux",
      diagnostics: "Install: abc\nLog: failed at /home/rama/Pictures/cat.png", contactEmail: "ada@example.com", contact: "ada@example.com" });
    expect(report.contactEmail).toBeUndefined();
    expect(report.contact).toBeUndefined();
    expect(report.diagnostics).toBe("Log: failed at <file>.png");
    expect(report.description).toBe("Pictures never load");
    expect(report.title).toBe("Bug report from Seira");
  });

  it("gives the public report one final title, cleaned of names, paths and secrets, or the generic one", () => {
    const base = { installId: "install-abc-123", source: "bot" as const, description: "x", appVersion: "0.1.178", platform: "linux", diagnostics: "" };
    const titleOf = (title: string | undefined, secrets: string[] = [], names: string[] = []) => publicDevsReport({ ...base, ...(title === undefined ? {} : { title }) }, secrets, { names }).title;
    expect(titleOf("Budi sees a blank page in C:\\Users\\budi\\x", [], ["Budi"])).toBe("sees a blank page in");
    expect(titleOf("Pictures never load")).toBe("Pictures never load");
    expect(titleOf("Failed for install-abc-123 on localhost:3000 and \\\\box\\share")).toBe("Failed for on and");
    expect(titleOf("Budi", [], ["Budi"])).toBe("Bug report from Seira");
    expect(titleOf("")).toBe("Bug report from Seira");
    expect(titleOf(undefined)).toBe("Bug report from Seira");
    expect(titleOf("The relay refused Zq9xK2mP.rTzwab9 twice", ["Zq9xK2mP.rTzwab9"])).toBe("The relay refused twice");
  });
});

describe("the fingerprint of one error", () => {
  it("is the one the offer report carries, so a @devs report can reuse it", () => {
    const words = { names: ["Sinta", "Rama Aditya"], messages: [MESSAGE] };
    const facts = { text: STACK, tool: "mcp__agents__read_sheet" };
    expect(offerFingerprint(facts, words)).toEqual(buildOfferReport(input()).fingerprint);
  });
});

describe("the public cleaner", () => {
  it("cleans a text as publicDevsReport cleans its fields", () => {
    const options = { names: ["Dewi Kartika"], bots: ["Scout"], others: ["Launch"] };
    const text = "Dewi Kartika asked Scout in Launch to read /home/dewi/plan.txt, mail dewi@example.test";
    const clean = publicTextCleaner(options)(text);
    expect(clean).not.toMatch(/Dewi|Kartika|Scout|Launch|example\.test|\/home/);
    expect(publicDevsReport({ installId: "x", source: "bot", description: text, appVersion: "1", platform: "p", diagnostics: "" }, [], options).description).toBe(clean);
  });
});

describe("the cleaners stay fast on a large adversarial text", () => {
  const SHAPES: Record<string, string> = {
    dots: "a.", spaces: "a ", slashes: "/ ", paths: "/a ", ats: "a@", letters: "a", scheme: "http://", back: "\\", drive: "C:/ ", key: "-----BEGIN PRIVATE KEY-----",
    quotes: "«", bearer: "Bearer ", header: "authorization:", assign: "key=", mail: "a.b.c@d.e.", tilde: "~/", dashes: "a-", marks: "<a>",
  };
  const clean = publicTextCleaner({ names: ["Ada Lovelace"], bots: ["Scout"], others: ["Launch"], messages: ["Please merge the March numbers now"] });
  for (const [name, unit] of Object.entries(SHAPES)) {
    it(`cleans 1 MiB of ${name} in under 3 s`, () => {
      const text = unit.repeat(Math.ceil((1024 * 1024) / unit.length));
      const started = performance.now();
      clean(text);
      expect(performance.now() - started).toBeLessThan(3_000);
    });
  }

  it("drops the cleaned end next to the bound, so a name that the bound splits never stays in part", () => {
    const text = `${"x".repeat(65_530)} Ada Lovelace ${"b ".repeat(2_000)}`;
    expect(text.indexOf("Ada")).toBe(65_531);
    expect(clean(text)).not.toMatch(/Ada|Lov/);
  });

  it("masks a private key block that the bound cuts after its BEGIN line", () => {
    const body = "FICTIONALKEYMATERIAL0123456789abcdef";
    const text = `${"x ".repeat(32_700)}\n-----BEGIN PRIVATE KEY-----\n${body}\n${body}\n-----END PRIVATE KEY-----\n${"y ".repeat(2_000)}`;
    expect(text.indexOf("-----BEGIN")).toBeLessThan(65_536);
    expect(text.indexOf("-----END")).toBeGreaterThan(65_536 - 40);
    expect(clean(text)).not.toContain("FICTIONALKEY");
    expect(redactReportText(`start\n-----BEGIN PRIVATE KEY-----\n${body}\n${body}`, [])).not.toContain("FICTIONALKEY");
  });

  it("masks a key=value secret that the bound cuts", () => {
    const secret = "fictional-secret-value-0123456789";
    for (const lead of [0, 3, 12, 20, 33]) {
      const text = `${"x".repeat(65_536 - lead)}password=${secret} ${"z ".repeat(500)}`;
      expect(clean(text), String(lead)).not.toMatch(/fictional|0123456789|secret-value/);
    }
  });
});
