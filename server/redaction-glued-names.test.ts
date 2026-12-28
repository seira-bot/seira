import { describe, expect, it } from "vitest";
import { redactSecretsInLine } from "../electron/diagnostics.mjs";
import { redactSecretsInText } from "../shared/redact.ts";
import { redactReportText } from "./devs-report.ts";
import { maskDiagnosticLine } from "./drivers/acp/exit-report.ts";

const VALUE = "fictional-value";
const MARK = "«redacted 27 chars»";
const GOOGLE = `ya29.${"B".repeat(24)}`;
const GITHUB = `ghp_${"A".repeat(36)}`;
const maskers = { diagnostics: redactSecretsInLine, devsReport: redactReportText, exitReport: maskDiagnosticLine };

describe("a secret name joined to the text before it", () => {
  it.each([
    ["a query after a mark", `https://a.test/cb?code=${MARK}&password: ${VALUE}`],
    ["a fragment after a mark", `https://a.test/${MARK}#Cookie: ${VALUE}`],
    ["a masked user info", `https://«redacted credentials»@a.test,password=p@${VALUE}`],
    ["a name after a token in a path", `https://a.test/${GOOGLE}token=${VALUE}`],
    ["a plain query", `https://a.test/cb?code=x&password: ${VALUE}`],
    ["a list after a host", `https://a.test,password=p@${VALUE}`],
    ["a name after a token", `${GITHUB}token=${VALUE}`],
    ["a second pair before a link", `api_key=${VALUE}&next=https://user:pw@b.test/y`],
    ["a path after a mark", `https://a.test/#«redacted»/Cookie: ${VALUE}`],
  ])("keeps the value hidden after %s", (_case, line) => {
    for (const [name, maskLine] of Object.entries(maskers)) {
      // The exit report reads neither of these two shapes as a link with a secret.
      if (name === "exitReport" && /^https:\/\/(?:«redacted credentials»@)?a\.test,|^api_key/.test(line)) continue;
      expect(maskLine(line), name).not.toContain(VALUE);
    }
  });

  it("keeps the value hidden when the line was masked once already", () => {
    const once = redactSecretsInText(`https://${GITHUB}@a.test,password=p@${VALUE}`);
    expect(redactSecretsInLine(once)).not.toContain(VALUE);
  });

  it("keeps a name in place only when its value follows", () => {
    const line = `${GOOGLE}secret=Cookie: ${VALUE}`;
    expect(maskDiagnosticLine(line)).not.toContain(VALUE);
  });
});

describe("a very long line", () => {
  it.each(["a.", "a-", "ya29.-", "token."])("is read in linear time when %s repeats", (piece) => {
    const line = piece.repeat(Math.ceil(140_000 / piece.length));
    const started = performance.now();
    redactSecretsInLine(line);
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it("is masked whole by the exit report", () => {
    const line = `https://a.test/${"a".repeat(8_000_000)}?code=${VALUE}`;
    expect(maskDiagnosticLine(line)).toBe(`«redacted ${line.length} chars»`);
  });
});
