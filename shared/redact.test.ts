// Cost of `redactSecretsInText`: long input must cost linear time and must still be masked.
import { describe, expect, it } from "vitest";

import { HELD_SECRET_MASK, REDACT_SCAN_LIMIT, addHeldSecretScrubber, heldSecretSpans, holdsCredential, joinSpans, mask, maskHomePaths, maskPrivateAddresses, redactForExternalText, redactForPublicText, redactSecretsInText, secretSpans } from "./redact.ts";

const LONG = 400_000;
// Before the fix these shapes cost minutes at this size. The limit is far above a healthy run (a few ms) and far below that.
const TIME_LIMIT_MS = 3000;
const JWT = `eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlLXZhbHVl`;
const PEM = `-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----`;

function timed(text: string): { out: string; ms: number } {
  const start = performance.now();
  const out = redactSecretsInText(text);
  return { out, ms: performance.now() - start };
}

describe("redactSecretsInText cost", () => {
  const shapes: Record<string, string> = {
    "a name run split by dashes": "a-".repeat(LONG / 2),
    "a scheme-like run split by dots": "a.".repeat(LONG / 2),
    "repeated jwt starts": "eyJ-".repeat(LONG / 4),
    "many private key starts without an end": "-----BEGIN PRIVATE KEY-----\n".repeat(LONG / 28),
    "a name run that ends in an equals sign": `${"a-".repeat(LONG / 2)}=`,
    "repeated key suffix": "a-a-a-key ".repeat(LONG / 10),
    "repeated key words": "token=".repeat(LONG / 6),
    "long white space after a bearer word": `Bearer${" ".repeat(LONG)}`,
    "long white space after a secret flag": `--token${" ".repeat(LONG)}`,
    "a long user name in a url": `http://${"a".repeat(LONG)}`,
  };
  for (const [name, text] of Object.entries(shapes)) {
    it(`finishes in bounded time for ${name}`, () => {
      expect(timed(text).ms).toBeLessThan(TIME_LIMIT_MS);
    });
  }

  it("still masks a secret that follows a long unbroken run", () => {
    const run = "a-".repeat(LONG / 2);
    expect(timed(`${run} api_key=abcdefgh12345`).out.endsWith("api_key=«redacted 13 chars»")).toBe(true);
    expect(timed(`${run} X_KEY=abc`).out.endsWith("X_KEY=«redacted 3 chars»")).toBe(true);
    expect(timed(`${"a.".repeat(LONG / 2)} https://user:hunter2hunter2@example.test/x`).out).toContain("https://user:«redacted 14 chars»@example.test/x");
    expect(timed(`${"eyJ-".repeat(LONG / 4)} ${JWT}`).out.endsWith(` «redacted ${JWT.length} chars»`)).toBe(true);
  });

  it("masks a private key block that follows many unfinished starts", () => {
    const out = timed(`${"-----BEGIN PRIVATE KEY-----\n".repeat(2000)}${PEM}`).out;
    expect(out).not.toContain("MIIEvQIBADANBgkqhkiG9w0BAQEFAASC");
    expect(out.endsWith("-----END PRIVATE KEY-----")).toBe(true);
  });
});

describe("redactSecretsInText coverage", () => {
  it("masks a jwt, with or without text joined to its start by a dash", () => {
    expect(redactSecretsInText(`token ${JWT} sent`)).toBe(`token «redacted ${JWT.length} chars» sent`);
    expect(redactSecretsInText(`id-${JWT}`)).toBe(`id-«redacted ${JWT.length} chars»`);
    expect(redactSecretsInText(`${JWT}\n${JWT}`)).toBe(`«redacted ${JWT.length} chars»\n«redacted ${JWT.length} chars»`);
    expect(holdsCredential(`id-${JWT}`)).toBe(true);
    expect(holdsCredential("eyJabcdefgh.short")).toBe(false);
  });

  it("masks key assignments, even when the name has a long prefix", () => {
    expect(redactSecretsInText("my-api_key=abcdefgh1234")).toBe("my-api_key=«redacted 12 chars»");
    expect(redactSecretsInText(`${"x".repeat(300)}_token="abcdefgh1234"`)).toBe(`${"x".repeat(300)}_token="«redacted 12 chars»"`);
    expect(redactSecretsInText("XAI_API_KEY=abc")).toBe("XAI_API_KEY=«redacted 3 chars»");
    expect(redactSecretsInText("hotkey=abcdefgh")).toBe("hotkey=abcdefgh");
    expect(redactSecretsInText("mytoken=abcdefgh")).toBe("mytoken=abcdefgh");
  });

  it("masks a key name with a colon, in JSON and YAML", () => {
    expect(redactSecretsInText('{"deepseek_key": "abcdef123456abcd"}')).toBe('{"deepseek_key": "«redacted 16 chars»"}');
    expect(redactSecretsInText("azure_openai_key: abcdef123456abcd")).toBe("azure_openai_key: «redacted 16 chars»");
    expect(redactSecretsInText("gemini-keys:'000000abcdef00000000'")).toBe("gemini-keys:'«redacted 20 chars»'");
  });

  it("keeps code and labels after a key name and a colon", () => {
    const text = '{ sort_key: someVeryLongVariableName, "settings_key": "settings.title", cache_key: a1b2c3, build_key: 1234567890123456 }';
    expect(redactSecretsInText(text)).toBe(text);
  });

  it("masks the password in a url and leaves a url without one", () => {
    expect(redactSecretsInText("redis://:S3cr3tP4ss@10.213.7.3:6379/0")).toBe("redis://:«redacted 10 chars»@10.213.7.3:6379/0");
    expect(redactSecretsInText("mongodb://admin:p@ss1234@db.example.test/app")).toBe("mongodb://admin:«redacted 8 chars»@db.example.test/app");
    expect(redactSecretsInText("mail a@b.test or see https://example.test/a@b")).toBe("mail a@b.test or see https://example.test/a@b");
    expect(redactSecretsInText("postgres://app:s3cr3t-pass@db.example.test:5432/x")).toBe("postgres://app:«redacted 11 chars»@db.example.test:5432/x");
    expect(redactSecretsInText("https://example.test/path?q=1")).toBe("https://example.test/path?q=1");
  });

  it("masks private key blocks and keeps text around them", () => {
    expect(redactSecretsInText(`before\n${PEM}\nafter`)).toBe("before\n-----BEGIN PRIVATE KEY-----\n«redacted 32 chars»\n-----END PRIVATE KEY-----\nafter");
    expect(redactSecretsInText(`${PEM}\n${PEM}`).match(/«redacted 32 chars»/g)).toHaveLength(2);
    // A block with no end is a key that a cut shortened: it runs to the end of the text.
    expect(redactSecretsInText("a\n-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkq")).not.toContain("MIIEvQ");
  });

  it("is idempotent", () => {
    const text = `${JWT} api_key=abcdefgh1234 https://u:pw123456@h.test/ ${PEM} --token abcdef Bearer abcdefghijklmnop`;
    const once = redactSecretsInText(text);
    expect(redactSecretsInText(once)).toBe(once);
  });
});

describe("redactSecretsInText scan limit", () => {
  const filler = (size: number) => "lorem ipsum dolor sit amet\n".repeat(Math.ceil(size / 27)).slice(0, size);

  it("leaves text under the limit to the matchers", () => {
    const text = `${filler(REDACT_SCAN_LIMIT / 2)} api_key=abcdefgh1234`;
    expect(redactSecretsInText(text).endsWith("api_key=«redacted 12 chars»")).toBe(true);
  });

  it("masks an oversize text whole, before any stage runs", () => {
    const secret = "sk-ant-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const text = `head api_key=abcdefgh1234\n${filler(REDACT_SCAN_LIMIT)}\n${secret} tail`;
    const { out, ms } = timed(text);
    expect(ms).toBeLessThan(TIME_LIMIT_MS);
    expect(out.startsWith(`[redacted ${text.length} chars]`)).toBe(true);
    expect(out).not.toContain("sk-ant");
    expect(out).not.toContain("abcdefgh1234");
    expect(redactSecretsInText(out)).toBe(out);
  });

  it("masks an oversize text before the held-secret scrubbers run", () => {
    let calls = 0;
    const remove = addHeldSecretScrubber((t) => { calls++; return t; });
    try {
      redactSecretsInText("A".repeat(REDACT_SCAN_LIMIT + 1));
      expect(calls).toBe(0);
      redactSecretsInText("A".repeat(REDACT_SCAN_LIMIT));
      expect(calls).toBe(1);
    } finally { remove(); }
  });

  it("masks an oversize unbroken run whole", () => {
    const out = redactSecretsInText(`start ${"A".repeat(REDACT_SCAN_LIMIT + 10)}`);
    expect(out.startsWith(`[redacted ${REDACT_SCAN_LIMIT + 16} chars]`)).toBe(true);
    expect(out).not.toContain("AAAA");
  });

  // A caller that counts the redacted text (a size limit, a page of rows, a file cap) must count what it counted before.
  describe("keeps the length and the UTF-8 size of the text it masks", () => {
    const bytes = (text: string) => Buffer.byteLength(text);
    const shapes: Record<string, string> = {
      ascii: "word ",
      "two-byte": "é",
      "three-byte": "€",
      "four-byte": "😀",
      mixed: "a€é😀 ",
    };
    for (const [name, unit] of Object.entries(shapes)) {
      it(name, () => {
        const text = unit.repeat(Math.ceil((REDACT_SCAN_LIMIT + 1) / unit.length)).concat("é");
        const out = redactSecretsInText(text);
        expect(out.length).toBe(text.length);
        expect(bytes(out)).toBe(bytes(text));
        expect(out).not.toBe(text);
        expect(redactSecretsInText(out)).toBe(out);
      });
    }

    it("when the text has only 3-byte characters, so no room is left for the marker", () => {
      const text = "€".repeat(REDACT_SCAN_LIMIT + 1);
      const out = redactSecretsInText(text);
      expect(out.length).toBe(text.length);
      expect(bytes(out)).toBe(bytes(text));
      expect(redactSecretsInText(out)).toBe(out);
    });

    it("a lone surrogate counts as 3 bytes, like Buffer counts it", () => {
      const text = `${"a".repeat(REDACT_SCAN_LIMIT)}\ud800\ud83d`;
      const out = redactSecretsInText(text);
      expect(out.length).toBe(text.length);
      expect(bytes(out)).toBe(bytes(text));
    });
  });
});

describe("redactForExternalText", () => {
  it("masks the given secrets, headers, secret-named values and credential shapes", () => {
    const secret = "plain-looking-value-without-a-shape";
    const out = redactForExternalText(`up ${secret}\nAuthorization: Bearer abcdefgh12345678\nSMTP_PASS=DummyPass9x\nset-cookie: sid=abc; theme=dark`, [secret]);
    expect(out).toBe(`up «redacted ${secret.length} chars»\nAuthorization: «redacted 23 chars»\nSMTP_PASS=«redacted 11 chars»\nset-cookie: «redacted 19 chars»`);
  });

  it("keeps ordinary text, links and numbers", () => {
    const text = "Fix the retry loop. See https://example.com/docs?page=2, port 18799, host 127.0.0.1 and mail ada@example.com.";
    expect(redactForExternalText(text, [])).toBe(text);
  });

  it("gives the same result when it runs twice", () => {
    const once = redactForExternalText("AZURE_OPENAI_KEY=Kq7Lm2Rt9Xv4Bz8Nw3Cy6Fp1Jd5Hs0Gb PGPASSWORD=DummyPg9pass", []);
    expect(redactForExternalText(once, [])).toBe(once);
  });
});

describe("maskPrivateAddresses", () => {
  it.each(["10.77.130.9", "172.16.77.9", "172.31.255.1", "192.168.213.7", [100, 101, 4, 9].join("."), "169.254.213.7", "127.0.0.1"])("masks %s", (address) => {
    expect(maskPrivateAddresses(`to ${address}:8080 and ${address}.`)).toBe("to «private address»:8080 and «private address».");
  });

  it.each(["172.15.0.1", "172.32.0.1", "100.63.0.1", "100.128.0.1", "192.0.2.10", "198.51.100.7", "203.0.113.9", "256.1.1.1", "10.213.7.1.5", "v1.2.3.4567"])("keeps %s", (address) => {
    expect(maskPrivateAddresses(`at ${address} up`)).toBe(`at ${address} up`);
  });

  it.each(["fd12:3456:789a::1", "fc00::1", "fe80::1ff:fe23:4567:890a", "fe80::1%eth0"])("masks the IPv6 address %s", (address) => {
    expect(maskPrivateAddresses(`peer [${address}]:443 lost`)).toBe("peer [«private address»]:443 lost");
  });

  it("keeps a public IPv6 address and runs in bounded time", () => {
    expect(maskPrivateAddresses("peer 2001:db8::1")).toBe("peer 2001:db8::1");
    for (const text of ["10.1.1.".repeat(LONG / 7), "fd00:".repeat(LONG / 5), `fd00${":0".repeat(LONG / 2)}`]) {
      const start = performance.now();
      maskPrivateAddresses(text);
      expect(performance.now() - start).toBeLessThan(TIME_LIMIT_MS);
    }
  });
});

describe("the places of secrets", () => {
  it.each([
    "Use sk-a1B2a1B2a1B2a1B2a1B2 and ghp_a1B2a1B2a1B2a1B2a1B2a1B2 today", `token ${JWT} sent`, "Authorization: Bearer abcdefgh12345678", "Authorization: Basic dXNlcjpwYXNz", 'password="hunter2hunter2" stays',
    "API-KEYS=abc, X_KEY=1 and x_key: a1b2c3d4e5f6a7b8", "call --token abc --password=x9 now", "redis://:p@ss@host.test/0 and https://ada:secret@host.test/x", "nothing here: tokens are 200 wide", "",
  ])("are the ones that redactSecretsInText masks: %s", (text) => {
    let shown = "", at = 0;
    for (const [from, to] of secretSpans(text)) {
      shown += text.slice(at, from) + mask(text.slice(from, to));
      at = to;
    }
    expect(shown + text.slice(at)).toBe(redactSecretsInText(text));
  });

  it("run from the first held secret of a text to its last, since a scrubber doesn't say how long one was", () => {
    const remove = addHeldSecretScrubber((text) => text.split("kittens").join(HELD_SECRET_MASK));
    try {
      expect(heldSecretSpans("the kittens key")).toEqual([[4, 11]]);
      expect(heldSecretSpans("a kittens b kittens c")).toEqual([[2, 19]]);
      expect(heldSecretSpans("nothing")).toEqual([]);
    } finally {
      remove();
    }
  });

  it("come in order, with those that touch as one", () => {
    expect(joinSpans([[8, 9], [0, 3], [2, 5], [5, 6], [8, Infinity]])).toEqual([[0, 6], [8, Infinity]]);
  });
});

describe("redactForPublicText", () => {
  it("masks home paths", () => {
    expect(maskHomePaths("/home/alex/a.ts /var/home/alex/b /Users/alex/c C:\\Users\\alex\\d C:/Users/alex/e")).toBe("~/a.ts ~/b ~/c ~\\d ~/e");
    expect(maskHomePaths("/srv/app/a.ts and /homepage")).toBe("/srv/app/a.ts and /homepage");
  });

  it("masks credentials, private addresses and home paths together, and keeps the rest", () => {
    const out = redactForPublicText("SMTP_PASS=DummyPass9x at 10.77.130.9 in /home/alex/x, public 198.51.100.7 and https://example.com/a?b=1");
    expect(out).toBe("SMTP_PASS=«redacted 11 chars» at «private address» in ~/x, public 198.51.100.7 and https://example.com/a?b=1");
  });
});

describe("Google credential shapes", () => {
  // Fake values, joined here so that no line of this file has the shape of a real credential.
  const filler = "FakeValue0123456789_fake-Value";
  const access = `${"ya29"}.${filler}`;
  const refresh = `${"1/"}/0${filler}`;
  const client = `${"GOCSPX"}-${filler}`;
  const code = `${"4/"}0A${filler}`;

  it.each([["access token", access], ["refresh token", refresh], ["client secret", client], ["sign-in code", code]])(
    "masks a %s in a sentence, in JSON, in a query and after a command",
    (_name, value) => {
      const masked = mask(value);
      expect(redactSecretsInText(`got ${value}. Next`)).toBe(`got ${masked}. Next`);
      expect(redactSecretsInText(`{"value":"${value}"}`)).toBe(`{"value":"${masked}"}`);
      expect(redactSecretsInText(`https://example.test/cb?v=${value}&state=x`)).toBe(`https://example.test/cb?v=${masked}&state=x`);
      expect(redactSecretsInText(`run ${value}\n`)).toBe(`run ${masked}\n`);
      expect(holdsCredential(`got ${value}`)).toBe(true);
    },
  );

  it("masks a slash escaped in a query or in JSON", () => {
    for (const value of [`${"4%2F"}0A${filler}`, `${"4\\/"}0A${filler}`, `${"1%2F"}%2f0${filler}`, `${"1\\/"}\\/0${filler}`]) {
      expect(redactSecretsInText(`v=${value}&x=1`)).toBe(`v=${mask(value)}&x=1`);
    }
  });

  it("masks a dotted access token whole", () => {
    const dotted = `${"ya29"}.c.${filler}.${filler}`;
    expect(redactSecretsInText(`got ${dotted}.`)).toBe(`got ${mask(dotted)}.`);
  });

  it.each([
    "const half = total 1// 2 rounds down",
    "x = 1//divisor_without_any_digit_in_its_long_name",
    "1//short1",
    "the score was 4/0 and then 4/0.5",
    "see objects/4/0a1b2c3d4e5f60718293a4b5c6d7e8f901234567",
    `v4/0A${filler}`,
    "ya29.short",
    "set GOCSPX-<your-secret> here",
  ])("keeps ordinary text: %s", (text) => {
    expect(redactSecretsInText(text)).toBe(text);
    expect(holdsCredential(text)).toBe(false);
  });
});
