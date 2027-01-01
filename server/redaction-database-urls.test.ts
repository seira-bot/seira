import { describe, expect, it } from "vitest";
import { redactSecretsInLine } from "../electron/diagnostics.mjs";
import { redactSecretsInText, secretSpans } from "../shared/redact.ts";
import { redactReportText } from "./devs-report.ts";
import { maskDiagnosticLine } from "./drivers/acp/exit-report.ts";

const SECRET = "FAKEvalue9";
const GITHUB = `ghp_${"A".repeat(36)}`;
const GOOGLE = `ya29.${"B".repeat(24)}`;
const ANTHROPIC = `sk-ant-${"C".repeat(24)}`;
const maskers = { diagnostics: redactSecretsInLine, devsReport: redactReportText, exitReport: maskDiagnosticLine, shared: redactSecretsInText };
const address = (scheme: string) => `${scheme}://user:${SECRET}@db/x`;

function expectHidden(line: string) {
  for (const [name, maskLine] of Object.entries(maskers)) {
    const once = maskLine(line);
    expect(once, name).not.toContain(SECRET);
    expect(maskLine(once), `${name}, twice`).not.toContain(SECRET);
  }
}

describe("the password in a database address", () => {
  it.each(["postgres", "postgresql", "mongodb+srv", "mysql", "redis", "amqp"])("is hidden in a bare %s address and after a plain name", (scheme) => {
    expectHidden(`connect failed: ${address(scheme)}`);
    expectHidden(`DATABASE_URL=${address(scheme)}`);
  });

  it.each(["postgres", "postgresql", "mongodb+srv"])("is hidden when a secret name stands in front of a %s address", (scheme) => {
    for (const lead of ["token=", "password: ", "DB_KEY=", "--token ", `${GITHUB}token=`, `${GOOGLE}password=`, `${ANTHROPIC}token=`, "https://a.test/cb?x=1&token= "]) {
      expectHidden(`${lead}${address(scheme)}`);
    }
  });

  it("is found by its place too", () => {
    const line = `token=${address("postgres")}`;
    const from = line.indexOf(SECRET);
    expect(secretSpans(line).some(([start, end]) => start <= from && end >= from + SECRET.length)).toBe(true);
  });

  it("leaves an address without a password as it is", () => {
    for (const line of ["DATABASE_URL=postgres://db.test:5432/x", "postgres://user@db.test/x"]) {
      for (const [name, maskLine] of Object.entries(maskers)) expect(maskLine(line), name).toBe(line);
    }
  });
});

describe("a token that ends in something like a flag", () => {
  it.each(["--qtoken", "--zzsecret", "--abcdefpassword"])("keeps its tail %s hidden", (tail) => {
    const line = `${ANTHROPIC}${tail}=fictional-value`;
    for (const [name, maskLine] of Object.entries({ devsReport: redactReportText, exitReport: maskDiagnosticLine, shared: redactSecretsInText })) {
      const out = maskLine(line);
      expect(out, name).not.toContain(tail.slice(0, -5));
      expect(out, name).not.toContain("fictional-value");
    }
  });
});

describe("a value that a masked token separates from its name", () => {
  it.each(["secret=", "token=", "password="])("is hidden in %s<token>=value", (name) => {
    expectHidden(`${name}${GOOGLE}=${SECRET}`);
    const line = `${name}${GOOGLE}=${SECRET}`;
    const from = line.indexOf(SECRET);
    expect(secretSpans(line).some(([start, end]) => start <= from && end >= from + SECRET.length)).toBe(true);
  });

  it.each(["--token", "--password", "--api-key"])("is hidden after %s joined to a token", (flag) => {
    expectHidden(`${GOOGLE}${flag} ${SECRET}`);
  });
});

describe("a second name after a masked token", () => {
  it.each(["pwd", "SMTP_PASS"])("keeps the value after %s hidden", (name) => {
    for (const line of [`secret=${GOOGLE}=${name}=${SECRET}`, `token="A"=${name}=${SECRET}`, `token="A"=${name}==${SECRET}`, `token="A"=${name}=&${SECRET}`]) {
      expect(redactReportText(line), line).not.toContain(SECRET);
      expect(redactReportText(redactSecretsInLine(line)), line).not.toContain(SECRET);
    }
    for (const line of [`secret=${GOOGLE}=${name}: ${SECRET}`, `secret=${GOOGLE}=${name} = ${SECRET}`]) {
      expect(redactReportText(line), line).not.toContain(SECRET);
    }
  });

  it.each(["", "=", "=="])("still hides a value that ends in %j", (padding) => {
    expectHidden(`secret=${GOOGLE}=${SECRET}${padding}`);
    expectHidden(`secret=${GOOGLE}=${SECRET}${padding} next`.replace(/(?<!=)= next$/, "="));
  });
});

describe("a long run of blanks", () => {
  const blanks = 256 * 1024;
  it.each([
    ["spaces", " ".repeat(blanks)],
    ["tabs", "\t".repeat(blanks)],
    ["spaces after a flag against a mark", `${GOOGLE}--token${" ".repeat(blanks)}`],
    ["spaces between a flag and its value", `«redacted 29 chars»--token${" ".repeat(blanks)}${SECRET}`],
  ])("is read in linear time: %s", (_case, line) => {
    const started = performance.now();
    redactSecretsInLine(line);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe("a name after a flag that stands against a masked token", () => {
  const chain = (line: string) => redactReportText(redactSecretsInLine(line));

  it.each([
    ["ya29", `${GOOGLE}--token SMTP_PASS="${SECRET}"`],
    ["sk-ant", `${ANTHROPIC}--token pwd: ${SECRET}`],
  ])("keeps the value hidden after a %s token", (_token, line) => {
    expect(chain(line)).not.toContain(SECRET);
  });

  it.each(["SMTP_PASS", "pwd", "password", "token"])("keeps the value of %s hidden", (name) => {
    for (const join of ["=", " =", " = ", ": ", " : "]) {
      for (const value of [SECRET, `"${SECRET}"`, `'${SECRET}'`]) {
        const line = `${GOOGLE}--token ${name}${join}${value}`;
        expect(chain(line), line).not.toContain(SECRET);
      }
    }
  });

  it("keeps both values hidden when a second name follows", () => {
    for (const line of [`${GOOGLE}--token pwd ='${SECRET},authorization ='Other7value`, `${GOOGLE}--token A/authorization=${SECRET}`]) {
      expect(chain(line), line).not.toContain(SECRET);
      expect(chain(line), line).not.toContain("Other7value");
    }
  });

  it.each(["--token", "password:", "api_key ="])("keeps a %s at the end of the line, for the value on the next one", (name) => {
    expect(chain(`${GOOGLE}--token pwd: x ${name}\n${SECRET}`)).not.toContain(SECRET);
  });

  it.each(["token", "password", "passwd", "api-key", "apikey", "secret", "access-key", "auth-token"])(
    "keeps a --%s that only blanks follow, for the value on the next line",
    (flag) => {
      for (const blanks of [" ".repeat(34), "\t".repeat(34), " \t".repeat(500)]) {
        expect(chain(`${GOOGLE}--token pwd: x --${flag}${blanks}\n${SECRET}`)).not.toContain(SECRET);
      }
    },
  );

  it.each(["", "RSA ", "EC ", "OPENSSH ", "ENCRYPTED "])("keeps the opening line of a cut %sprivate key", (kind) => {
    const opening = `-----BEGIN ${kind}PRIVATE KEY-----`;
    for (const before of ["pwd: x ", "k=", "k = ", "x"]) {
      expect(chain(`${GOOGLE}--token ${before}${opening}\n${SECRET}`), before).not.toContain(SECRET);
    }
    expect(chain(`${GOOGLE}--token pwd: x ${opening}${SECRET}`)).not.toContain(SECRET);
  });

  it.each(["passwords:", "secrets:", "tokens =", "access_key:", "access-keys:", "private_key =", `password${" ".repeat(64)}:`])(
    "keeps a line-end %s that an earlier rule passed over",
    (name) => {
      expect(chain(`secret="«redacted 29 chars»--passwd ${name}\n${SECRET}"`)).not.toContain(SECRET);
    },
  );

  it("keeps the value hidden behind a doubled separator", () => {
    for (const join of [": =", " = : ", "= ="]) {
      expect(chain(`${GOOGLE}--token pwd${join}${SECRET}`), join).not.toContain(SECRET);
    }
  });

  const PAT = `github_pat_${"A".repeat(40)}`;

  it.each([["ghp", GITHUB], ["ya29", GOOGLE]])("masks a whole name=value after flags glued to a %s token", (_kind, token) => {
    expect(chain(`${token}--token abc--token SMTP_PASS=Zq9@${SECRET}`)).not.toContain(SECRET);
  });

  it.each([["ghp", GITHUB], ["github_pat", PAT]])("masks the last value of three flags glued after a %s token", (_kind, token) => {
    expect(chain(`${token}--token FAKEfirst12345--token abc--password ${SECRET}`)).not.toContain(SECRET);
    expect(chain(`${token}--token abc--token abc--password ${SECRET}`)).not.toContain(SECRET);
    expect(chain(`${token}--token abc--token\nabc--password ${SECRET}`)).not.toContain(SECRET);
  });

  it("masks a flag glued to a value when an assignment follows it", () => {
    expect(chain(`${ANTHROPIC}--token cookiecookie--token\nSMTP_PASS"=${SECRET}`)).not.toContain(SECRET);
    expect(chain(`${GOOGLE}--api-key SMTP_PASS--auth-token${" \t".repeat(40)}pwd:${SECRET}`)).not.toContain(SECRET);
  });

  it.each([["ghp", GITHUB], ["ya29", GOOGLE]].flatMap(([kind, token]) =>
    ["--auth-token ", "--access-key ", "pwd=--password "].map((next) => [kind, next, token])),
  )("masks the next line when a longer word ends in bearer after a %s token: %s", (_kind, next, token) => {
    expect(chain(`${token}--token grant: clientBearer\n${next}${SECRET}`)).not.toContain(SECRET);
  });

  it("keeps a standalone Bearer that ends the line", () => {
    expect(redactSecretsInLine(`${GOOGLE}--token grant: Bearer\n${SECRET}`)).toContain("Bearer\n");
    expect(chain(`${GOOGLE}--token grant: Bearer\n${SECRET}`)).not.toContain(SECRET);
  });

  it("keeps the flag, and reads long runs after it in linear time", () => {
    expect(redactSecretsInLine(`${GOOGLE}--token pwd: ${SECRET}`)).toContain("»--token ");
    const run = 256 * 1024;
    for (const tail of [" ".repeat(run), "a".repeat(run), `a${" ".repeat(run)}`, `a${"=".repeat(run)}`, `a:${" ".repeat(run)}`, `a: ${" ".repeat(run)}x`, `a: x --token${" ".repeat(run)}`, `x--token${" ".repeat(run)}`, `x--token ${"a".repeat(run)}`, `a: ${"'=".repeat(run / 2)}`, `a: ${"-----BEGIN ".repeat(run / 11)}`, `a: ${"-----END PRIVATE KEY-----".repeat(run / 25)}`]) {
      const started = performance.now();
      redactSecretsInLine(`${GOOGLE}--token ${tail}`);
      expect(performance.now() - started).toBeLessThan(1000);
    }
  });
});
